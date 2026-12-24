import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate as settleAsync } from "node:timers/promises";
import {
  KEYCHAIN_ACCOUNTS,
  MARKER,
  OmpAuthCoordinator,
  antigravityAccountEmail,
  authReady,
  createKeychain,
  formatLogoutSummary,
  inspectAcpAuth,
  keychain,
  logoutFollow,
  ompCredentialSummary,
  removeOmpCredentialRecord,
  runCmdKey,
  runSecurity,
  secretService,
  type CredentialClearRequest,
  type FreshGoogleLoginAttempt,
  type OmpCommandContext,
} from "../extension/auth-sync.ts";
import { createSecretService } from "../extension/secret-service.ts";
import { accountAuthMarker } from "../extension/runtime/constants.ts";
import type { TierConnection } from "../extension/tier-connection.ts";
import { clearAntigravityCredentials } from "../extension/runtime.mjs";

const settle = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
// These tests exercise a removable macOS keychain on every host. Keep the Linux
// Secret Service probe away from the real user keyring unless a test opts in.
const noSecretService = async () => undefined;
keychain.applicable = true;
secretService.present = noSecretService;
secretService.remove = noSecretService;
secretService.applicable = false;
const NOT_FOUND_STDERR = "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain.";

interface AuthFixture {
  coordinator: OmpAuthCoordinator;
  ctx: OmpCommandContext;
  notices: string[];
  logoutCallCount: () => number;
  storeMarker: (accountId?: string) => void;
  lend: (...accountIds: string[]) => void;
  removeMarker: () => void;
  fireGeneration: () => void;
  followedNotices: () => string[];
  catalogInvalidationCount: () => number;
  emit: (name: string, event: unknown) => void;
}

function authCoordinatorFixture(overrides: {
  logoutAllRuntimes?: () => Promise<void>;
  clearSessions?: () => Promise<void>;
  clearCredentials?: (request?: CredentialClearRequest) => void;
  closeAllRuntimes?: () => Promise<void>;
  isPoolBusy?: () => boolean;
  stateDir?: string;
  deferGeneration?: boolean;
  watchableCredentials?: boolean;
  onCatalogInvalidate?: () => void;
  connections?: Set<TierConnection>;
} = {}): AuthFixture {
  const generationListeners: (() => void)[] = [];
  const piHandlers = new Map<string, ((event: unknown, ctx: OmpCommandContext) => unknown)[]>();
  const ompCredentials = new Map<string, { refresh: string; accountId?: string; authorizedAt?: number }>();
  let loans: { type: "oauth"; refresh: string; access: string; accountId: string }[] = [];
  const notices: string[] = [];
  const logouts: string[] = [];
  let catalogInvalidations = 0;
  const ctx: OmpCommandContext = {
    ui: { notify: (text: string) => { notices.push(text); } },
    modelRegistry: {
      authStorage: {
        credentials: {
          getOAuth: (provider: string) => ompCredentials.get(provider) ?? loans[0],
          list: provider => {
            const marker = ompCredentials.get(provider);
            const rows = marker ? [{ type: "oauth", ...marker }, ...loans] : loans;
            return rows.map(credential => ({ credential }));
          },
          remove: async (provider: string) => {
            ompCredentials.delete(provider);
            if (!overrides.deferGeneration) for (const listener of generationListeners) listener();
          },
          ...(overrides.watchableCredentials === false ? {} : {
            onGeneration: (listener: () => void) => {
              generationListeners.push(listener);
              return () => {
                const index = generationListeners.indexOf(listener);
                if (index !== -1) generationListeners.splice(index, 1);
              };
            },
          }),
        },
      },
    },
  };
  const coordinator = new OmpAuthCoordinator({
    pi: {
      on: (name, handler) => {
        const handlers = piHandlers.get(name) ?? [];
        handlers.push(handler);
        piHandlers.set(name, handlers);
      },
    },
    connections: overrides.connections ?? new Set(),
    stateDir: overrides.stateDir,
    isPoolBusy: overrides.isPoolBusy ?? (() => false),
    logoutAllRuntimes: overrides.logoutAllRuntimes ?? (async () => { logouts.push("logout"); }),
    clearSessions: overrides.clearSessions ?? (async () => {
      logouts.push("logout");
    }),
    clearCredentials: overrides.clearCredentials ?? (() => {}),
    closeAllRuntimes: overrides.closeAllRuntimes ?? (async () => {}),
    onSyncProvider: () => {},
    onCatalogInvalidate: () => {
      catalogInvalidations++;
      overrides.onCatalogInvalidate?.();
    },
  });
  const fireGeneration = () => { for (const listener of generationListeners) listener(); };
  const emit = (name: string, event: unknown) => {
    for (const handler of piHandlers.get(name) ?? []) handler(event, ctx);
  };
  return {
    coordinator,
    ctx,
    notices,
    logoutCallCount: () => logouts.length,
    lend: (...ids) => {
      loans = ids.map(accountId => ({ type: "oauth", refresh: "remote-refresh-sentinel", access: accountAuthMarker(accountId), accountId }));
      fireGeneration();
    },
    storeMarker: accountId => {
      ompCredentials.set("antigravity-acp-provider", { refresh: MARKER, authorizedAt: Date.now(), accountId });
      fireGeneration();
    },
    removeMarker: () => { ompCredentials.delete("antigravity-acp-provider"); fireGeneration(); },
    fireGeneration,
    followedNotices: () => notices.filter(text => text.includes("finished the logout OMP started")),
    catalogInvalidationCount: () => catalogInvalidations,
    emit,
  };
}

// beginFreshGoogleLogin deletes files from the ACP directory; keep that inside
// a throwaway GEMINI_HOME so no test can reach the real login.
async function withTempGeminiHome(run: () => Promise<void>): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-sync-"));
  const savedHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = home;
  try {
    await run();
  } finally {
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
}

test("keychain classification separates confirmed absence from failures", async () => {
  const confirmedMissing = { code: 44, killed: false, signal: null, stderr: NOT_FOUND_STDERR };
  const failures: unknown[] = [
    { ...confirmedMissing, stderr: "security: SecKeychainSearchCopyNext: unexpected status -25308." },
    { ...confirmedMissing, stderr: undefined },
    { ...confirmedMissing, code: 1 },
    { ...confirmedMissing, code: "44" },
    { ...confirmedMissing, code: null, killed: true, signal: "SIGTERM" },
    { ...confirmedMissing, signal: "SIGKILL" },
    { ...confirmedMissing, code: "ENOENT" },
    { code: "ETIMEDOUT", killed: false, signal: null },
    new Error("spawn failure without exec metadata"),
    null,
  ];
  for (const error of failures) {
    const kc = createKeychain(async () => { throw error; }, "darwin");
    await assert.rejects(kc.present(), /Unable to inspect the Antigravity keychain entry/);
    await assert.rejects(kc.remove(), /Unable to remove the Antigravity keychain entry/);
  }
  const missing = createKeychain(async () => { throw confirmedMissing; }, "darwin");
  assert.equal(await missing.present(), false);
  assert.equal(await missing.remove(), false);
  const present = createKeychain(async () => undefined, "darwin");
  assert.equal(await present.present(), true);
  assert.equal(await present.remove(), true);
});

test("macOS keychain accepts the CLI account and removes all accounts", async () => {
  const calls: string[][] = [];
  const present = new Set(["antigravity"]);
  const kc = createKeychain(async args => {
    calls.push(args);
    const account = args[args.indexOf("-a") + 1];
    if (args[0] === "find-generic-password" && present.has(account)) return;
    if (args[0] === "delete-generic-password" && present.delete(account)) return;
    throw { code: 44, killed: false, signal: null, stderr: NOT_FOUND_STDERR };
  }, "darwin");

  assert.equal(await kc.present(), true);
  assert.deepEqual(calls.slice(0, 3), [
    ["find-generic-password", "-s", "gemini", "-a", "antigravity-acp"],
    ["find-generic-password", "-s", "gemini", "-a", "antigravity-unified"],
    ["find-generic-password", "-s", "gemini", "-a", "antigravity"],
  ]);

  calls.length = 0;
  assert.equal(await kc.remove(), true);
  assert.deepEqual(calls, [
    ["delete-generic-password", "-s", "gemini", "-a", "antigravity-acp"],
    ["delete-generic-password", "-s", "gemini", "-a", "antigravity-unified"],
    ["delete-generic-password", "-s", "gemini", "-a", "antigravity"],
  ]);
  assert.equal(present.size, 0);
});

test("authReady accepts a Windows CLI-only Credential Manager login", async () => {
  const originalApplicable = keychain.applicable;
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const savedApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const calls: string[][] = [];
  const windows = createKeychain(async () => {
    throw new Error("macOS security must not run on Windows");
  }, "win32", async args => {
    calls.push(args);
    // `cmdkey /list` repeats the target once in its header and once inside the
    // stored item's own block.
    return args[0] === "/list:LegacyGeneric:target=gemini:antigravity"
      ? "\r\nCurrently stored credentials for LegacyGeneric:target=gemini:antigravity:\r\n\r\n" +
        "    Target: LegacyGeneric:target=gemini:antigravity\r\n    Type: Generic \r\n    User: antigravity\r\n\r\n"
      : `\r\nCurrently stored credentials for ${args[0]!.slice("/list:".length)}:\r\n\r\n* NONE *\r\n`;
  });
  keychain.applicable = windows.applicable;
  keychain.present = windows.present;
  keychain.remove = windows.remove;
  try {
    await withTempGeminiHome(async () => {
      assert.equal(await authReady(), true);
    });
    assert.deepEqual(calls, [
      ["/list:LegacyGeneric:target=gemini:antigravity-acp"],
      ["/list:LegacyGeneric:target=gemini:antigravity-unified"],
      ["/list:LegacyGeneric:target=gemini:antigravity"],
    ]);
  } finally {
    keychain.applicable = originalApplicable;
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    if (savedApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedApiKey;
  }
});

test("runCmdKey hides the Windows console window on Credential Manager probes", async () => {
  let captured: { file: string; args: readonly string[]; options: { timeout: number; windowsHide: boolean } } | undefined;
  const stdout = await runCmdKey(
    ["/list:LegacyGeneric:target=gemini:antigravity"],
    "cmdkey",
    async (file, args, options) => {
      captured = { file, args, options };
      return { stdout: "* NONE *\r\n" };
    },
  );
  assert.equal(stdout, "* NONE *\r\n");
  assert.deepEqual(captured, {
    file: "cmdkey",
    args: ["/list:LegacyGeneric:target=gemini:antigravity"],
    options: { timeout: 3000, windowsHide: true },
  });
});

test("a Windows Credential Manager query that stores nothing is not a login", async () => {
  const empty = async (args: string[]) =>
    `\r\nCurrently stored credentials for LegacyGeneric:${args[0]!.slice("/list:LegacyGeneric:".length)}:\r\n\r\n* NONE *\r\n`;
  for (const account of KEYCHAIN_ACCOUNTS) {
    const kc = createKeychain(async () => undefined, "win32", empty);
    assert.equal(await kc.present(), false,
      `${account}: cmdkey echoes the queried target in its header even when no item is stored`);
  }
  // A stored item repeats the target inside its own block, so the same probe
  // must still report the login it does hold.
  const stored = async (args: string[]) => {
    const target = args[0]!.slice("/list:LegacyGeneric:".length);
    return target !== "target=gemini:antigravity"
      ? empty(args)
      : `\r\nCurrently stored credentials for LegacyGeneric:${target}:\r\n\r\n` +
        `    Target: LegacyGeneric:${target}\r\n    Type: Generic \r\n    User: antigravity\r\n\r\n`;
  };
  assert.equal(await createKeychain(async () => undefined, "win32", stored).present(), true);
});

test("a Windows Credential Manager query error is unknown, not an absence", async () => {
  const empty = async (args: string[]) =>
    `\r\nCurrently stored credentials for LegacyGeneric:${args[0]!.slice("/list:LegacyGeneric:".length)}:\r\n\r\n* NONE *\r\n`;
  for (const failingQuery of [0, 1, 2]) {
    let query = 0;
    const kc = createKeychain(async () => undefined, "win32", async args => {
      if (query++ === failingQuery) throw new Error("cmdkey is unavailable");
      return empty(args);
    });
    assert.equal(await kc.present(), undefined,
      `query ${failingQuery + 1} failed; absence cannot be proven`);
  }
});

test("Windows Credential Manager entries are removed durably", async () => {
  const stored = new Set(["antigravity-acp", "antigravity-unified", "antigravity"]);
  const calls: string[][] = [];
  const kc = createKeychain(async () => {
    throw new Error("macOS security must not run on Windows");
  }, "win32", async args => {
    calls.push(args);
    const query = args[0]!;
    if (query.startsWith("/delete:LegacyGeneric:target=gemini:")) {
      const account = query.slice("/delete:LegacyGeneric:target=gemini:".length);
      if (!stored.delete(account)) throw new Error("credential not found");
      return "";
    }
    const account = query.slice("/list:LegacyGeneric:target=gemini:".length);
    if (!stored.has(account)) return "* NONE *\r\n";
    const target = `target=gemini:${account}`;
    return `Currently stored credentials for LegacyGeneric:${target}:\r\n    Target: LegacyGeneric:${target}\r\n`;
  });
  assert.equal(kc.applicable, true);
  assert.equal(await kc.present(), true);
  assert.equal(await kc.remove(), true);
  assert.deepEqual(calls, [
    ["/list:LegacyGeneric:target=gemini:antigravity-acp"],
    ["/delete:LegacyGeneric:target=gemini:antigravity-acp"],
    ["/delete:LegacyGeneric:target=gemini:antigravity-unified"],
    ["/delete:LegacyGeneric:target=gemini:antigravity"],
  ]);
  assert.equal(await kc.present(), false);
  assert.equal(stored.size, 0);
});

// Detection must accept a unified-only Credential Manager login, and logout
// must remove it without depending on a legacy credential being present.
test("authReady accepts a Windows unified-only Credential Manager login", async () => {
  const originalApplicable = keychain.applicable;
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const savedApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const calls: string[][] = [];
  const unifiedTarget = "target=gemini:antigravity-unified";
  const windows = createKeychain(async () => {
    throw new Error("macOS security must not run on Windows");
  }, "win32", async args => {
    calls.push(args);
    const target = args[0]!.slice("/list:LegacyGeneric:".length);
    if (target !== unifiedTarget) return `\r\nCurrently stored credentials for LegacyGeneric:${target}:\r\n\r\n* NONE *\r\n`;
    return "\r\nCurrently stored credentials for LegacyGeneric:target=gemini:antigravity-unified:\r\n\r\n" +
      "    Target: LegacyGeneric:target=gemini:antigravity-unified\r\n    Type: Generic \r\n    User: antigravity\r\n\r\n";
  });
  keychain.applicable = windows.applicable;
  keychain.present = windows.present;
  keychain.remove = windows.remove;
  try {
    await withTempGeminiHome(async () => {
      assert.equal(await authReady(), true, "a unified-only agy 1.6.x login must be a complete local login");
    });
    assert.deepEqual(calls, [
      ["/list:LegacyGeneric:target=gemini:antigravity-acp"],
      ["/list:LegacyGeneric:target=gemini:antigravity-unified"],
    ]);
  } finally {
    keychain.applicable = originalApplicable;
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    if (savedApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedApiKey;
  }
});

test("a Windows logout removes the stored unified credential", async () => {
  const stored = new Set(["antigravity-unified"]);
  const calls: string[][] = [];
  const kc = createKeychain(async () => {
    throw new Error("macOS security must not run on Windows");
  }, "win32", async args => {
    calls.push(args);
    const query = args[0]!;
    if (query.startsWith("/delete:LegacyGeneric:target=gemini:")) {
      const account = query.slice("/delete:LegacyGeneric:target=gemini:".length);
      if (!stored.delete(account)) throw new Error("credential not found");
      return "";
    }
    const account = query.slice("/list:LegacyGeneric:target=gemini:".length);
    if (!stored.has(account)) return "* NONE *\r\n";
    const target = `target=gemini:${account}`;
    return `Currently stored credentials for LegacyGeneric:${target}:\r\n    Target: LegacyGeneric:${target}\r\n`;
  });
  assert.equal(await kc.present(), true);
  assert.equal(await kc.remove(), true);
  assert.deepEqual(calls, [
    ["/list:LegacyGeneric:target=gemini:antigravity-acp"],
    ["/list:LegacyGeneric:target=gemini:antigravity-unified"],
    ["/delete:LegacyGeneric:target=gemini:antigravity-acp"],
    ["/delete:LegacyGeneric:target=gemini:antigravity-unified"],
    ["/delete:LegacyGeneric:target=gemini:antigravity"],
  ]);
  assert.equal(await kc.present(), false);
  assert.ok(stored.has("antigravity-unified") === false, "the unified entry must not survive logout");
  assert.equal(stored.size, 0);
});

test("authReady accepts a CLI-only keychain login", async () => {
  const originalPresent = keychain.present;
  const savedApiKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  const missing = { code: 44, killed: false, signal: null, stderr: NOT_FOUND_STDERR };
  let lookedUpCli = false;
  keychain.present = createKeychain(async args => {
    const account = args[args.indexOf("-a") + 1];
    if (account === "antigravity") {
      lookedUpCli = true;
      return;
    }
    throw missing;
  }, "darwin").present;
  try {
    await withTempGeminiHome(async () => {
      assert.equal(await authReady(), true);
      assert.equal(lookedUpCli, true, "authReady must consult the CLI keychain account");
      lookedUpCli = false;
      const directory = path.join(process.env.GEMINI_HOME!, "antigravity-acp");
      await fs.mkdir(directory);
      await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ auth: { type: "oauth-personal" } }));
      assert.equal(await authReady(() => "managed-acp"), false,
        "the legacy managed channel must not trust a CLI-only keychain login");
      assert.equal(lookedUpCli, false, "the managed channel must not query the CLI account");
    });
  } finally {
    keychain.present = originalPresent;
    if (savedApiKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedApiKey;
  }
});

test("managed OAuth accepts its own macOS keychain item without reading its secret", async t => {
  const originalForce = process.env.AGY_ACP_FORCE_FILE_STORAGE;
  const originalKey = process.env.GEMINI_API_KEY;
  delete process.env.AGY_ACP_FORCE_FILE_STORAGE;
  delete process.env.GEMINI_API_KEY;
  const queries: string[][] = [];
  t.mock.method(keychain, "present", createKeychain(async args => { queries.push(args); }, "darwin").present);
  try {
    await withTempGeminiHome(async () => {
      const directory = path.join(process.env.GEMINI_HOME!, "antigravity-acp");
      await fs.mkdir(directory);
      const settings = path.join(directory, "settings.json");
      const managed = () => "managed-acp" as const;
      assert.equal(await authReady(managed), false, "a different profile's item does not select OAuth in this profile");
      await fs.writeFile(settings, JSON.stringify({ auth: { type: "oauth-personal" } }));
      assert.equal(await authReady(managed), true);
      assert.deepEqual(queries, [["find-generic-password", "-s", "gemini", "-a", "antigravity-acp"]]);
      for (const flag of ["1", "TRUE", "yes"]) {
        process.env.AGY_ACP_FORCE_FILE_STORAGE = flag;
        assert.equal(await authReady(managed), false, `file backend selected with ${flag}`);
      }
      delete process.env.AGY_ACP_FORCE_FILE_STORAGE;
      await fs.writeFile(settings, JSON.stringify({ auth: { type: "gemini-api-key" } }));
      assert.equal(await authReady(managed), false);
      await fs.writeFile(settings, JSON.stringify({ auth: { type: "oauth-personal" } }));
      await fs.writeFile(path.join(directory, "logged-out"), "{}");
      assert.equal(await authReady(managed), false);
      assert.equal(queries.length, 1);
    });
  } finally {
    if (originalForce === undefined) delete process.env.AGY_ACP_FORCE_FILE_STORAGE; else process.env.AGY_ACP_FORCE_FILE_STORAGE = originalForce;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = originalKey;
  }
});

test("non-darwin platforms skip the subprocess entirely", async () => {
  let runnerCalls = 0;
  const kc = createKeychain(async () => { runnerCalls++; }, "linux");
  assert.equal(await kc.present(), undefined);
  assert.equal(await kc.remove(), undefined);
  assert.equal(runnerCalls, 0);
});

test("a gated runner leaves the microtask queue running", async () => {
  const gate = Promise.withResolvers<void>();
  const kc = createKeychain(() => gate.promise, "darwin");
  const pending = kc.present();
  let ran = false;
  await Promise.resolve().then(() => { ran = true; });
  assert.ok(ran, "queued microtasks must run while the keychain query is pending");
  gate.resolve();
  assert.equal(await pending, true);
});

test("runSecurity keeps the event loop responsive in a real subprocess", async () => {
  const script = `setTimeout(() => { process.stderr.write(${JSON.stringify(NOT_FOUND_STDERR)}); process.exit(44); }, 150);`;
  const kc = createKeychain(() => runSecurity(["-e", script], process.execPath), "darwin");
  let ticks = 0;
  const timer = setInterval(() => { ticks++; }, 20);
  try {
    assert.equal(await kc.present(), false);
  } finally {
    clearInterval(timer);
  }
  assert.ok(ticks >= 1, `interval ticks while the keychain subprocess runs: ${ticks}`);
});

test("a hung security subprocess rejects through the timeout path", async () => {
  const kc = createKeychain(() => runSecurity(["-e", "setTimeout(() => {}, 3500);"], process.execPath), "darwin");
  await assert.rejects(kc.present(), /Unable to inspect the Antigravity keychain entry/);
});

test("durable removal fails closed before marker removal and fresh login skips platform stores", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-sync-"));
  const savedHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = home;
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => true;
  keychain.remove = async () => true;
  logoutFollow.removalRetryMs = 0;
  try {
    const fixture = authCoordinatorFixture();
    fixture.storeMarker();
    await assert.rejects(fixture.coordinator.performCommandLogout(fixture.ctx, { global: true }),
      /Unable to confirm removal of the Antigravity/);
    assert.equal(ompCredentialSummary(fixture.ctx).record, "non-secret managed marker",
      "a failed platform-store removal must not remove the OMP marker");
    assert.equal(fixture.coordinator.apiKeyFallback, true,
      "a failed platform-store removal must not sync the provider as logged out");
    assert.equal(fixture.catalogInvalidationCount(), 0);
    const attempt = await fixture.coordinator.beginFreshGoogleLogin();
    fixture.coordinator.cancelFreshGoogleLogin(attempt);
    assert.equal(ompCredentialSummary(fixture.ctx).record, "non-secret managed marker",
      "an isolated fresh login must not touch the OMP marker");
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.removalRetryMs = originalRetryMs;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

// The Linux Secret Service item is a complete local login: the ACP server reads
// it before its file store, so no acp_token.json exists to inspect.
test("a keyring login is oauth-refreshable when no token file exists", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  const originalKeychainPresent = keychain.present;
  let secretCalls = 0;
  process.env.GEMINI_HOME = home;
  delete process.env.GEMINI_API_KEY;
  keychain.present = async () => undefined;
  secretService.present = async () => { secretCalls++; return true; };
  try {
    const auth = await inspectAcpAuth();
    assert.equal(auth.status, "oauth-refreshable");
    assert.equal(auth.authType, "oauth-personal");
    assert.equal(auth.keyring, true);
    assert.equal(auth.tokenFile, false);
    assert.equal(auth.settingsFile, false);
    assert.equal(await authReady(), true);
    assert.ok(secretCalls > 0, "only the injected keyring runner may be probed");
    await assert.rejects(fs.access(path.join(home, "antigravity-acp", "acp_token.json")));
    assert.deepEqual(await fs.readdir(home), [], "the isolated store stays untouched");
    assert.equal(process.env.GEMINI_HOME, home);
    // An explicit auth type in the settings file survives the keyring fallback.
    await fs.mkdir(path.join(home, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(home, "antigravity-acp", "settings.json"),
      JSON.stringify({ auth: { type: "oauth-enterprise" } }));
    const typed = await inspectAcpAuth();
    assert.equal(typed.status, "oauth-refreshable");
    assert.equal(typed.authType, "oauth-enterprise");
    assert.equal(typed.settingsFile, true);
    assert.equal(typed.keyring, true);
  } finally {
    keychain.present = originalKeychainPresent;
    secretService.present = noSecretService;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
  assert.equal(process.env.GEMINI_API_KEY, savedKey);
});

test("a corrupt token file does not mask a valid keyring login", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_HOME = home;
  delete process.env.GEMINI_API_KEY;
  secretService.present = async () => true;
  try {
    const directory = path.join(home, "antigravity-acp");
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, "acp_token.json"), "{not-json");
    const auth = await inspectAcpAuth();
    assert.equal(auth.status, "oauth-refreshable");
    assert.equal(auth.authType, "oauth-personal");
    assert.equal(auth.tokenFile, true);
    assert.equal(auth.keyring, true);
    assert.equal(await authReady(), true);
  } finally {
    secretService.present = noSecretService;
    if (savedHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = savedKey;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("an absent keyring item stays missing and not ready", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  const originalKeychainPresent = keychain.present;
  process.env.GEMINI_HOME = home;
  delete process.env.GEMINI_API_KEY;
  keychain.present = async () => undefined;
  secretService.present = async () => false;
  try {
    const auth = await inspectAcpAuth();
    assert.equal(auth.status, "missing");
    assert.equal(auth.keyring, undefined);
    assert.equal(auth.tokenFile, false);
    assert.equal(await authReady(), false);
  } finally {
    keychain.present = originalKeychainPresent;
    secretService.present = noSecretService;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
  assert.equal(process.env.GEMINI_API_KEY, savedKey);
});

test("api-key and token-file logins keep priority over the keyring", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  let secretCalls = 0;
  process.env.GEMINI_HOME = home;
  process.env.GEMINI_API_KEY = "synthetic-api-key";
  secretService.present = async () => { secretCalls++; return true; };
  try {
    const apiKey = await inspectAcpAuth();
    assert.equal(apiKey.status, "api-key-env");
    assert.equal(apiKey.authType, "gemini-api-key");
    assert.equal(apiKey.keyring, undefined);
    delete process.env.GEMINI_API_KEY;
    await fs.mkdir(path.join(home, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(home, "antigravity-acp", "acp_token.json"),
      JSON.stringify({ refresh_token: "synthetic-refresh-token" }));
    const file = await inspectAcpAuth();
    assert.equal(file.status, "oauth-refreshable");
    assert.equal(file.tokenFile, true);
    assert.equal(file.keyring, undefined);
    assert.equal(await authReady(), true);
    assert.equal(secretCalls, 0, "the keyring is only consulted when the file store is missing");
  } finally {
    secretService.present = noSecretService;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
  assert.equal(process.env.GEMINI_API_KEY, savedKey);
});

test("a CLI file token makes authReady true without a keychain entry", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-cli-file-"));
  const savedHome = process.env.GEMINI_HOME;
  const savedKey = process.env.GEMINI_API_KEY;
  const originalKeychainPresent = keychain.present;
  process.env.GEMINI_HOME = home;
  delete process.env.GEMINI_API_KEY;
  keychain.present = async () => false;
  secretService.present = async () => false;
  try {
    await fs.mkdir(path.join(home, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(home, "antigravity-acp", "antigravity-oauth-token"),
      JSON.stringify({ auth_method: "consumer", token: { refresh_token: "synthetic-cli-refresh" } }));
    const auth = await inspectAcpAuth();
    assert.equal(auth.status, "oauth-refreshable");
    assert.equal(auth.tokenFile, false);
    assert.equal(await authReady(), true);
  } finally {
    keychain.present = originalKeychainPresent;
    secretService.present = noSecretService;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    if (savedKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = savedKey;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
  assert.equal(process.env.GEMINI_API_KEY, savedKey);
});

test("the CLI file token supplies the account email when acp_token.json is absent", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-cli-email-"));
  const savedHome = process.env.GEMINI_HOME;
  const originalAccountEmail = secretService.accountEmail;
  let keyringCalls = 0;
  process.env.GEMINI_HOME = home;
  secretService.accountEmail = async () => { keyringCalls++; return "keyring@example.com"; };
  try {
    await fs.mkdir(path.join(home, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(home, "antigravity-acp", "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "cli@example.com", token: { refresh_token: "synthetic-cli-refresh" } }));
    assert.equal(await antigravityAccountEmail(), "cli@example.com");
    assert.equal(keyringCalls, 0, "the file email wins over the keyring fallback");
  } finally {
    secretService.accountEmail = originalAccountEmail;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
});

test("account email sources distinguish managed agy CLI tokens from legacy managed-acp tokens", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-email-source-"));
  const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  try {
    await fs.mkdir(path.join(home, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(home, "antigravity-acp", "acp_token.json"),
      JSON.stringify({ id_token: `x.${b64url({ email: "legacy-acp@example.com" })}.y` }));
    await fs.writeFile(path.join(home, "antigravity-acp", "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "managed-cli@example.com", token: { refresh_token: "r" } }));
    await fs.mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await fs.writeFile(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({ id_token_email: "home-cli@example.com", token: { refresh_token: "r" } }));

    assert.equal(await antigravityAccountEmail("managed-acp", home), "legacy-acp@example.com");
    assert.equal(await antigravityAccountEmail("managed", home), "managed-cli@example.com");
    assert.equal(await antigravityAccountEmail("cli", home), "managed-cli@example.com");
    assert.equal(await antigravityAccountEmail(undefined, home), "legacy-acp@example.com");

    await fs.rm(path.join(home, "antigravity-acp", "antigravity-oauth-token"));
    assert.equal(await antigravityAccountEmail("managed", home), "home-cli@example.com");
    assert.equal(await antigravityAccountEmail("cli", home), "home-cli@example.com");
    assert.equal(await antigravityAccountEmail("managed-acp", home), "legacy-acp@example.com");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("the unified CLI file token supplies the account email", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-unified-email-"));
  try {
    const cliDir = path.join(home, ".gemini", "antigravity-cli");
    await fs.mkdir(cliDir, { recursive: true });
    await fs.writeFile(path.join(cliDir, "antigravity-oauth-token-unified"),
      JSON.stringify({ id_token_email: "unified@example.com", unified: true, token: { refresh_token: "synthetic-unified-refresh" } }));
    await fs.writeFile(path.join(cliDir, "antigravity-oauth-token-unified-session"), "");
    assert.equal(await antigravityAccountEmail("cli", home), "unified@example.com");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("global logout clears platform keyring entries while fresh login leaves them untouched", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const originalKeychainApplicable = keychain.applicable;
  const originalKeychainPresent = keychain.present;
  const originalKeychainRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretRemove = secretService.remove;
  const originalRetryMs = logoutFollow.removalRetryMs;
  const order: string[] = [];
  let present = true, keyringRemoves = 0, keychainRemoves = 0, closed = false;
  process.env.GEMINI_HOME = home;
  logoutFollow.removalRetryMs = 0;
  keychain.applicable = false;
  keychain.present = async () => undefined;
  keychain.remove = async () => { keychainRemoves++; return undefined; };
  secretService.applicable = true;
  secretService.present = async () => present;
  secretService.remove = async () => {
    assert.equal(closed, true, "adapter runtimes must exit before the keyring is cleared");
    keyringRemoves++;
    order.push("keyring-remove");
    present = false;
    return true;
  };
  try {
    const fixture = authCoordinatorFixture({
      logoutAllRuntimes: async () => { order.push("logout"); },
      closeAllRuntimes: async () => { order.push("close"); closed = true; },
    });
    const result = await fixture.coordinator.performCommandLogout(fixture.ctx, { global: true });
    assert.equal(result.keyringRemoved, true);
    assert.equal(result.keychainRemoved, undefined, "the macOS keychain does not apply here");
    assert.equal(result.ompMarker, "absent");
    assert.equal(keyringRemoves, 1);
    assert.equal(keychainRemoves, 0);
    assert.ok(order.indexOf("logout") < order.indexOf("keyring-remove"), JSON.stringify(order));
    assert.ok(order.indexOf("close") < order.indexOf("keyring-remove"), JSON.stringify(order));
    present = true;
    const attempt = await fixture.coordinator.beginFreshGoogleLogin();
    fixture.coordinator.cancelFreshGoogleLogin(attempt);
    assert.equal(keyringRemoves, 1, "an isolated fresh login never removes the global keyring entry");
    assert.equal(present, true, "the keyring entry stays intact for the legacy profile");
    assert.ok(order.lastIndexOf("close") > order.indexOf("keyring-remove"), "fresh login still closes runtimes");
  } finally {
    keychain.applicable = originalKeychainApplicable;
    keychain.present = originalKeychainPresent;
    keychain.remove = originalKeychainRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = noSecretService;
    secretService.remove = originalSecretRemove;
    logoutFollow.removalRetryMs = originalRetryMs;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
});

test("a keyring entry that survives logout removal does not block an isolated fresh login", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const originalKeychainApplicable = keychain.applicable;
  const originalKeychainPresent = keychain.present;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretRemove = secretService.remove;
  const originalRetryMs = logoutFollow.removalRetryMs;
  let removes = 0;
  process.env.GEMINI_HOME = home;
  logoutFollow.removalRetryMs = 0;
  keychain.applicable = false;
  keychain.present = async () => undefined;
  secretService.applicable = true;
  // The removal claims success but a dying server flushes the item back.
  secretService.present = async () => true;
  secretService.remove = async () => { removes++; return true; };
  try {
    const fixture = authCoordinatorFixture();
    await assert.rejects(fixture.coordinator.performCommandLogout(fixture.ctx, { global: true }),
      /Unable to confirm removal of the Antigravity/);
    assert.ok(removes >= 2, "removal is verified across repeated attempts");
    const beforeLogin = removes;
    const attempt = await fixture.coordinator.beginFreshGoogleLogin();
    fixture.coordinator.cancelFreshGoogleLogin(attempt);
    assert.equal(removes, beforeLogin, "an isolated fresh login never probes or removes the global keyring entry");
  } finally {
    keychain.applicable = originalKeychainApplicable;
    keychain.present = originalKeychainPresent;
    secretService.applicable = originalSecretApplicable;
    secretService.present = noSecretService;
    secretService.remove = originalSecretRemove;
    logoutFollow.removalRetryMs = originalRetryMs;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
});

test("a failing keyring removal fails logout but does not block an isolated fresh login", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-keyring-"));
  const savedHome = process.env.GEMINI_HOME;
  const originalKeychainApplicable = keychain.applicable;
  const originalKeychainPresent = keychain.present;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretRemove = secretService.remove;
  const originalRetryMs = logoutFollow.removalRetryMs;
  process.env.GEMINI_HOME = home;
  logoutFollow.removalRetryMs = 0;
  keychain.applicable = false;
  keychain.present = async () => undefined;
  secretService.applicable = true;
  secretService.present = async () => true;
  secretService.remove = async () => undefined;
  try {
    const fixture = authCoordinatorFixture();
    await assert.rejects(fixture.coordinator.performCommandLogout(fixture.ctx, { global: true }),
      /Unable to confirm removal of the Antigravity/);
    const attempt = await fixture.coordinator.beginFreshGoogleLogin();
    fixture.coordinator.cancelFreshGoogleLogin(attempt);
  } finally {
    keychain.applicable = originalKeychainApplicable;
    keychain.present = originalKeychainPresent;
    secretService.applicable = originalSecretApplicable;
    secretService.present = noSecretService;
    secretService.remove = originalSecretRemove;
    logoutFollow.removalRetryMs = originalRetryMs;
    if (savedHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
  assert.equal(process.env.GEMINI_HOME, savedHome);
});

test("an unreachable Linux Secret Service does not block a fresh login", async () => {
  const originalKeychainApplicable = keychain.applicable;
  const originalKeychainPresent = keychain.present;
  const originalKeychainRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretPresent = secretService.present;
  const originalSecretRemove = secretService.remove;
  const inapplicableKeychain = createKeychain(async () => undefined, "linux");
  const unreachable = createSecretService(async () => {
    throw Object.assign(new Error("synthetic unavailable Secret Service"), { code: "ENOENT" });
  }, "linux");
  keychain.applicable = inapplicableKeychain.applicable;
  keychain.present = inapplicableKeychain.present;
  keychain.remove = inapplicableKeychain.remove;
  secretService.applicable = unreachable.applicable;
  secretService.present = unreachable.present;
  secretService.remove = unreachable.remove;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture();
      assert.equal(await secretService.present(), undefined,
        "the Linux fixture is applicable but its keyring cannot be reached");
      // No secret-tool, no Secret Service and no D-Bus bus: the ACP server
      // stores tokens in its file store, so an unreachable keyring is simply
      // absent rather than an unconfirmed credential that must block login.
      const attempt = await fixture.coordinator.beginFreshGoogleLogin();
      fixture.coordinator.cancelFreshGoogleLogin(attempt);
      assert.equal(fixture.logoutCallCount(), 1, "ordinary file cleanup still runs");
    });
  } finally {
    keychain.applicable = originalKeychainApplicable;
    keychain.present = originalKeychainPresent;
    keychain.remove = originalKeychainRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = originalSecretPresent;
    secretService.remove = originalSecretRemove;
  }
});

test("a fresh login ignores truly inapplicable credential stores", async () => {
  const originalKeychainApplicable = keychain.applicable;
  const originalKeychainPresent = keychain.present;
  const originalKeychainRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretPresent = secretService.present;
  const originalSecretRemove = secretService.remove;
  let runnerCalls = 0;
  const unsupportedKeychain = createKeychain(async () => { runnerCalls++; }, "linux");
  const unsupportedSecretService = createSecretService(async () => { runnerCalls++; return ""; }, "darwin");
  keychain.applicable = unsupportedKeychain.applicable;
  keychain.present = unsupportedKeychain.present;
  keychain.remove = unsupportedKeychain.remove;
  secretService.applicable = unsupportedSecretService.applicable;
  secretService.present = unsupportedSecretService.present;
  secretService.remove = unsupportedSecretService.remove;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture();
      const attempt = await fixture.coordinator.beginFreshGoogleLogin();
      fixture.coordinator.cancelFreshGoogleLogin(attempt);
      assert.equal(fixture.logoutCallCount(), 1, "ordinary file cleanup still runs");
      assert.equal(runnerCalls, 0, "unsupported platform stores never execute their runners");
    });
  } finally {
    keychain.applicable = originalKeychainApplicable;
    keychain.present = originalKeychainPresent;
    keychain.remove = originalKeychainRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = originalSecretPresent;
    secretService.remove = originalSecretRemove;
  }
});

test("the logout summary names platform stores only when they were touched", () => {
  const keychainName = process.platform === "win32" ? "Windows Credential Manager" : "macOS keychain";
  const both = formatLogoutSummary({ keychainRemoved: true, keyringRemoved: true, ompMarker: "removed" });
  assert.match(both,
    new RegExp(`Google credentials, saved ACP sessions, the ${keychainName} entry, the system keyring entry and the OMP marker record cleared`));
  assert.doesNotMatch(both, /token|secret|refresh/i);
  assert.match(formatLogoutSummary({ keychainRemoved: undefined, keyringRemoved: false }),
    /The system keyring entry was not present or not removable/);
  assert.doesNotMatch(formatLogoutSummary({ keychainRemoved: false, keyringRemoved: undefined }),
    /system keyring/, "an inapplicable keyring stays out of the summary");
  const local = formatLogoutSummary({ keychainRemoved: undefined, keyringRemoved: undefined, ompMarker: "removed" });
  assert.equal(local,
    "Antigravity ACP: logged out — Google credentials, saved ACP sessions and the OMP marker record cleared.");
  assert.doesNotMatch(local, /keychain|keyring|Credential Manager/i);
  const followedLocal = formatLogoutSummary({ keychainRemoved: undefined, keyringRemoved: undefined, followed: true });
  assert.equal(followedLocal,
    "Antigravity ACP: finished the logout OMP started — Google credentials and saved ACP sessions cleared.");
  assert.doesNotMatch(followedLocal, /keychain|keyring|Credential Manager/i);
});

test("default command logout is local and never probes or removes platform stores", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretPresent = secretService.present;
  const originalSecretRemove = secretService.remove;
  let platformCalls = 0;
  keychain.present = async () => { platformCalls++; return true; };
  keychain.remove = async () => { platformCalls++; return true; };
  secretService.applicable = true;
  secretService.present = async () => { platformCalls++; return true; };
  secretService.remove = async () => { platformCalls++; return true; };
  const clearRequests: CredentialClearRequest[] = [];
  try {
    const fixture = authCoordinatorFixture({ clearCredentials: request => { clearRequests.push(request); } });
    fixture.storeMarker();
    const result = await fixture.coordinator.performCommandLogout(fixture.ctx);
    assert.equal(result.keychainRemoved, undefined);
    assert.equal(result.keyringRemoved, undefined);
    assert.equal(result.ompMarker, "removed");
    assert.equal(platformCalls, 0, "default logout must not touch platform stores");
    assert.deepEqual(clearRequests, [{ kind: "logout", global: false }]);
    assert.equal(fixture.catalogInvalidationCount(), 1);
    const summary = formatLogoutSummary(result);
    assert.doesNotMatch(summary, /keychain|keyring|Credential Manager/i);
    assert.match(summary, /Google credentials, saved ACP sessions and the OMP marker record cleared/);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = originalSecretPresent;
    secretService.remove = originalSecretRemove;
  }
});

test("global command logout removes legacy keychain and keyring entries", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretPresent = secretService.present;
  const originalSecretRemove = secretService.remove;
  const originalRetryMs = logoutFollow.removalRetryMs;
  let keychainEntry = true, keychainRemoves = 0, keyringEntry = true, keyringRemoves = 0;
  keychain.present = async () => keychainEntry;
  keychain.remove = async () => { keychainRemoves++; keychainEntry = false; return true; };
  secretService.applicable = true;
  secretService.present = async () => keyringEntry;
  secretService.remove = async () => { keyringRemoves++; keyringEntry = false; return true; };
  logoutFollow.removalRetryMs = 0;
  const clearRequests: CredentialClearRequest[] = [];
  try {
    const fixture = authCoordinatorFixture({ clearCredentials: request => { clearRequests.push(request); } });
    fixture.storeMarker();
    const result = await fixture.coordinator.performCommandLogout(fixture.ctx, { global: true });
    assert.equal(result.keychainRemoved, true);
    assert.equal(result.keyringRemoved, true);
    assert.equal(result.ompMarker, "removed");
    assert.deepEqual(clearRequests, [{ kind: "logout", global: true }]);
    assert.equal(keychainRemoves, 1);
    assert.equal(keyringRemoves, 1);
    assert.equal(keychainEntry, false);
    assert.equal(keyringEntry, false);
    const keychainName = process.platform === "win32" ? "Windows Credential Manager" : "macOS keychain";
    assert.match(formatLogoutSummary(result),
      new RegExp(`Google credentials, saved ACP sessions, the ${keychainName} entry, the system keyring entry and the OMP marker record cleared`));
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = originalSecretPresent;
    secretService.remove = originalSecretRemove;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("global command logout retries a platform entry flushed back during verification", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalDelayMs = logoutFollow.removalRetryMs;
  let entry = true;
  let removeCalls = 0;
  let flushOnce = true;
  keychain.present = async () => entry;
  keychain.remove = async () => {
    removeCalls++;
    if (!entry) return false;
    entry = false;
    if (flushOnce) {
      flushOnce = false;
      setTimeout(() => { entry = true; }, 0);
    }
    return true;
  };
  secretService.applicable = false;
  logoutFollow.removalRetryMs = 10;
  try {
    const fixture = authCoordinatorFixture();
    const result = await fixture.coordinator.performCommandLogout(fixture.ctx, { global: true });
    assert.equal(result.keychainRemoved, true);
    assert.equal(result.keyringRemoved, undefined);
    assert.equal(removeCalls, 2, "the flushed-back entry is removed again");
    assert.equal(entry, false);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    secretService.applicable = originalSecretApplicable;
    logoutFollow.removalRetryMs = originalDelayMs;
  }
});

test("the followed logout clears local credentials without touching platform stores", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretPresent = secretService.present;
  const originalSecretRemove = secretService.remove;
  const originalDelayMs = logoutFollow.delayMs;
  let platformCalls = 0;
  keychain.present = async () => { platformCalls++; return true; };
  keychain.remove = async () => { platformCalls++; return true; };
  secretService.applicable = true;
  secretService.present = async () => { platformCalls++; return true; };
  secretService.remove = async () => { platformCalls++; return true; };
  logoutFollow.delayMs = 5;
  const clearRequests: CredentialClearRequest[] = [];
  try {
    const fixture = authCoordinatorFixture({ clearCredentials: request => { clearRequests.push(request); } });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(40);
    const followed = fixture.followedNotices();
    assert.equal(followed.length, 1, "exactly one followed logout");
    assert.equal(followed[0],
      "Antigravity ACP: finished the logout OMP started — Google credentials and saved ACP sessions cleared.");
    assert.doesNotMatch(followed[0]!, /keychain|keyring|Credential Manager/i);
    assert.equal(platformCalls, 0, "the OMP /logout follow-up must not probe or remove platform stores");
    assert.deepEqual(clearRequests, [{ kind: "logout", global: false }]);
    assert.equal(fixture.catalogInvalidationCount(), 1);
    await settle(40);
    assert.equal(fixture.followedNotices().length, 1, "no duplicate follow-up logout");
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = originalSecretPresent;
    secretService.remove = originalSecretRemove;
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("only the removed account may be lent again during the logout delay", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const accounts of [["a"], ["b"], ["a", "b"]]) {
    let cleared = false;
    const fixture = authCoordinatorFixture({ clearCredentials: () => { cleared = true; } });
    fixture.storeMarker("a");
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.removeMarker();
    fixture.lend(...accounts);
    t.mock.timers.tick(logoutFollow.delayMs);
    await settleAsync();
    assert.equal(cleared, !accounts.includes("b"), `re-listed accounts: ${accounts}`);
  }
});

test("an account that appears while logout waits for an idle runtime cancels cleanup", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let busy = true;
  const fixture = authCoordinatorFixture({ isPoolBusy: () => busy });
  fixture.storeMarker("a");
  fixture.coordinator.watchOmpCredentials(fixture.ctx);
  fixture.removeMarker();
  t.mock.timers.tick(logoutFollow.delayMs);
  await settleAsync();
  fixture.lend("b");
  busy = false;
  t.mock.timers.tick(logoutFollow.retryMs);
  await settleAsync();
  assert.equal(fixture.logoutCallCount(), 0);
});

test("another account listed during runtime teardown protects its sessions and credentials", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let cleared = false;
  const fixture = authCoordinatorFixture({
    closeAllRuntimes: async () => { fixture.lend("a", "b"); },
    clearCredentials: () => { cleared = true; },
  });
  fixture.storeMarker("a");
  fixture.coordinator.watchOmpCredentials(fixture.ctx);
  fixture.removeMarker();
  t.mock.timers.tick(logoutFollow.delayMs);
  await settleAsync();
  assert.equal(fixture.logoutCallCount(), 0);
  assert.equal(cleared, false);
});

test("a marker restored mid-flight keeps the re-logged-in local credentials", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  let removeCalls = 0;
  let clearCalls = 0;
  keychain.present = async () => true;
  keychain.remove = async () => { removeCalls++; return true; };
  const originalDelayMs = logoutFollow.delayMs;
  logoutFollow.delayMs = 5;
  let releaseTeardown: () => void = () => {};
  const teardown = new Promise<void>(resolve => { releaseTeardown = resolve; });
  try {
    const fixture = authCoordinatorFixture({
      closeAllRuntimes: () => teardown,
      clearCredentials: () => { clearCalls++; },
    });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(20);
    fixture.storeMarker();
    releaseTeardown();
    await settle(40);
    assert.equal(clearCalls, 0, "the re-logged-in local credentials must not be cleared");
    assert.equal(removeCalls, 0, "the platform store must not be touched");
    assert.equal(fixture.followedNotices().length, 0);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("a marker restored while the followed logout waits for owned processes keeps local credentials", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const exit = Promise.withResolvers<unknown>();
  const connection = { process: { alive: true, exited: exit.promise } } as unknown as TierConnection;
  let clearCalls = 0;
  keychain.present = async () => { throw new Error("the followed logout must not probe the platform store"); };
  keychain.remove = async () => { throw new Error("the followed logout must not remove the platform store"); };
  logoutFollow.delayMs = 5;
  try {
    const fixture = authCoordinatorFixture({
      connections: new Set([connection]),
      clearCredentials: () => { clearCalls++; },
    });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(20);
    assert.equal(clearCalls, 0, "the followed logout waits for the owned process");
    (connection.process as { alive: boolean }).alive = false;
    fixture.storeMarker();
    exit.resolve({ code: 0 });
    await settle(40);
    assert.equal(clearCalls, 0, "the re-logged-in marker must prevent clearing local credentials");
    assert.equal(fixture.followedNotices().length, 0);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("a marker restored during session clear keeps the re-logged-in token file", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-restore-"));
  const savedHome = process.env.GEMINI_HOME;
  let removeCalls = 0;
  let releaseClear: () => void = () => {};
  const clearGate = new Promise<void>(resolve => { releaseClear = resolve; });
  process.env.GEMINI_HOME = home;
  keychain.present = async () => true;
  keychain.remove = async () => { removeCalls++; return true; };
  logoutFollow.delayMs = 5;
  try {
    const directory = path.join(home, "antigravity-acp");
    await fs.mkdir(directory, { recursive: true });
    const token = path.join(directory, "acp_token.json");
    await fs.writeFile(token, '{"refresh_token":"new-account"}\n');
    const fixture = authCoordinatorFixture({
      clearSessions: () => clearGate,
      clearCredentials: () => clearAntigravityCredentials(),
    });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(20);
    fixture.storeMarker();
    releaseClear();
    await settle(40);
    assert.equal(await fs.readFile(token, "utf8"), '{"refresh_token":"new-account"}\n');
    assert.equal(removeCalls, 0, "the platform credential store must not be touched");
    assert.equal(fixture.catalogInvalidationCount(), 0);
    assert.equal(fixture.followedNotices().length, 0);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    if (savedHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("a failed followed logout surfaces one error notice without unhandled rejections", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  const originalDelayMs = logoutFollow.delayMs;
  logoutFollow.delayMs = 5;
  try {
    const fixture = authCoordinatorFixture({
      clearSessions: async () => { throw new Error("session store clear failed"); },
    });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(30);
    assert.equal(unhandled.length, 0, "the followed logout failure must be handled");
    const errors = fixture.notices.filter(text => text.includes("could not be finished"));
    assert.equal(errors.length, 1, `exactly one retry hint: ${JSON.stringify(fixture.notices)}`);
    assert.equal(fixture.followedNotices().length, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("a followed logout completes locally while legacy platform entries stay present", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalSecretApplicable = secretService.applicable;
  const originalSecretPresent = secretService.present;
  const originalSecretRemove = secretService.remove;
  const originalDelayMs = logoutFollow.delayMs;
  let clearCalls = 0, platformCalls = 0;
  keychain.present = async () => { platformCalls++; return true; };
  keychain.remove = async () => { platformCalls++; return false; };
  secretService.applicable = true;
  secretService.present = async () => { platformCalls++; return true; };
  secretService.remove = async () => { platformCalls++; return undefined; };
  logoutFollow.delayMs = 5;
  try {
    const fixture = authCoordinatorFixture({ clearCredentials: () => { clearCalls++; } });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(60);
    assert.equal(clearCalls, 1, "local credentials are cleared without platform confirmation");
    assert.equal(fixture.catalogInvalidationCount(), 1);
    assert.equal(fixture.followedNotices().length, 1);
    assert.equal(platformCalls, 0, "the follow-up logout must not touch platform stores");
    assert.equal(fixture.notices.filter(text => text.includes("could not be finished")).length, 0);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    secretService.applicable = originalSecretApplicable;
    secretService.present = originalSecretPresent;
    secretService.remove = originalSecretRemove;
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("a failure on the busy-retry path is also contained", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (error: unknown) => unhandled.push(error);
  process.on("unhandledRejection", onUnhandled);
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.retryMs;
  logoutFollow.delayMs = 5;
  logoutFollow.retryMs = 5;
  let busy = true;
  try {
    const fixture = authCoordinatorFixture({
      clearSessions: async () => { throw new Error("session store clear failed"); },
      isPoolBusy: () => busy,
    });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(20);
    assert.equal(fixture.notices.filter(text => text.includes("could not be finished")).length, 0,
      "a busy pool defers the followed logout before any failure can occur");
    busy = false;
    await settle(30);
    assert.equal(unhandled.length, 0);
    assert.equal(fixture.notices.filter(text => text.includes("could not be finished")).length, 1);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.retryMs = originalRetryMs;
  }
});

test("a generation event after the command logout triggers no redundant follow", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  const originalDelayMs = logoutFollow.delayMs;
  logoutFollow.delayMs = 5;
  try {
    const fixture = authCoordinatorFixture({ deferGeneration: true });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    const result = await fixture.coordinator.performCommandLogout(fixture.ctx);
    assert.equal(result.ompMarker, "removed");
    fixture.fireGeneration();
    await settle(50);
    assert.equal(fixture.logoutCallCount(), 1, "only the command logout may run");
    assert.equal(fixture.followedNotices().length, 0);
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("credential watcher sends followed-logout notices to the latest OMP context", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  const originalDelayMs = logoutFollow.delayMs;
  logoutFollow.delayMs = 5;
  try {
    const fixture = authCoordinatorFixture();
    const secondNotices: string[] = [];
    const secondCtx = { ...fixture.ctx, ui: { notify: (text: string) => { secondNotices.push(text); } } };
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.coordinator.watchOmpCredentials(secondCtx);
    fixture.coordinator.watchOmpCredentials({ ui: { notify: () => {} } } as OmpCommandContext);
    fixture.storeMarker();
    fixture.removeMarker();
    await settle(40);
    assert.ok(secondNotices.some(text => text.includes("finished the logout OMP started")));
    assert.equal(fixture.followedNotices().length, 0, "the stale first context must not receive the notice");
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
  }
});

test("after repeated child contexts are released, the parent's credential changes still follow logout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(keychain, "present", async () => false);
  const parent = authCoordinatorFixture();
  const child = authCoordinatorFixture();
  const parentKey = {}, childKey = {};
  const coordinator = parent.coordinator;
  parent.storeMarker();
  child.storeMarker();
  coordinator.watchOmpCredentials(child.ctx, childKey);
  coordinator.watchOmpCredentials(parent.ctx, parentKey);
  coordinator.watchOmpCredentials({ ...child.ctx }, childKey);
  coordinator.forHost(childKey).watchOmpCredentials({ ...child.ctx });
  coordinator.releaseHost(childKey);

  parent.removeMarker();
  t.mock.timers.tick(logoutFollow.delayMs);
  await settleAsync();
  assert.equal(parent.logoutCallCount(), 1);
  assert.equal(parent.followedNotices().length, 1);
  assert.equal(child.followedNotices().length, 0);
});

test("a pending followed logout does not read or notify a released final context", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(keychain, "present", async () => false);
  const fixture = authCoordinatorFixture();
  fixture.coordinator.watchOmpCredentials(fixture.ctx);
  fixture.storeMarker();
  fixture.removeMarker();
  fixture.coordinator.releaseContext();

  t.mock.timers.tick(logoutFollow.delayMs);
  await settleAsync();
  assert.equal(fixture.logoutCallCount(), 0);
  assert.equal(fixture.followedNotices().length, 0);
});

test("a followed logout that finishes after child release notifies the live parent", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(keychain, "present", async () => false);
  const closing = Promise.withResolvers<void>();
  const parent = authCoordinatorFixture({ closeAllRuntimes: () => closing.promise });
  const parentKey = {}, childKey = {};
  const childNotices: string[] = [];
  parent.coordinator.watchOmpCredentials(parent.ctx, parentKey);
  parent.coordinator.forHost(childKey).watchOmpCredentials({
    ...parent.ctx, ui: { notify: text => { childNotices.push(text); } },
  });
  parent.storeMarker();
  parent.removeMarker();
  t.mock.timers.tick(logoutFollow.delayMs);
  parent.coordinator.releaseHost(childKey);
  closing.resolve();
  await settleAsync();
  assert.equal(parent.logoutCallCount(), 1, "session cleanup runs after runtime teardown");
  assert.equal(parent.followedNotices().length, 1);
  assert.deepEqual(childNotices, []);
});

test("host command views share logout and fresh login state", async t => {
  t.mock.method(keychain, "present", async () => false);
  await withTempGeminiHome(async () => {
    const fixture = authCoordinatorFixture();
    const parent = fixture.coordinator.forHost({});
    const child = fixture.coordinator.forHost({});
    parent.watchOmpCredentials(fixture.ctx);
    child.watchOmpCredentials({ ...fixture.ctx });
    fixture.storeMarker();

    assert.equal((await child.performCommandLogout(fixture.ctx)).ompMarker, "removed");
    assert.equal(fixture.coordinator.apiKeyFallback, false);
    const cancelled = await parent.beginFreshGoogleLogin();
    child.cancelFreshGoogleLogin(cancelled);
    assert.equal(fixture.coordinator.apiKeyFallback, false, "cancellation must not undo the shared logout");
    const successful = await child.beginFreshGoogleLogin();
    parent.noteLoginSucceeded(successful);
    assert.equal(fixture.coordinator.apiKeyFallback, true, "sign-in restores the shared provider fallback");
  });
});

test("a fresh login waits for an in-flight followed logout", async t => {
  t.mock.method(keychain, "present", async () => false);
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  const closing = Promise.withResolvers<void>();
  let closeCalls = 0;
  let login: Promise<FreshGoogleLoginAttempt> | undefined;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture({
        closeAllRuntimes: async () => {
          closeCalls++;
          if (closeCalls === 1) await closing.promise;
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      fixture.removeMarker();
      for (let iteration = 0; iteration < 100 && closeCalls === 0; iteration++) await settle(1);
      assert.equal(closeCalls, 1, "the followed logout is tearing down runtimes");
      let settled = false;
      login = fixture.coordinator.beginFreshGoogleLogin().then(attempt => {
        settled = true;
        return attempt;
      });
      await settle(10);
      assert.equal(settled, false, "the fresh login must wait for the followed logout");
      assert.equal(closeCalls, 1, "the fresh login must not start its own teardown");
      closing.resolve();
      const attempt = await login;
      assert.equal(closeCalls, 2, "the fresh login proceeds after the followed logout");
      fixture.coordinator.cancelFreshGoogleLogin(attempt);
    });
  } finally {
    closing.resolve();
    await login?.catch(() => undefined);
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("an explicit logout waits for an in-flight followed logout", async t => {
  t.mock.method(keychain, "present", async () => false);
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  const closing = Promise.withResolvers<void>();
  let closeCalls = 0;
  let command: Promise<{
    keychainRemoved: boolean | undefined;
    keyringRemoved: boolean | undefined;
    ompMarker: "removed" | "absent" | "unavailable";
  }> | undefined;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    const fixture = authCoordinatorFixture({
      closeAllRuntimes: async () => {
        closeCalls++;
        if (closeCalls === 1) await closing.promise;
      },
    });
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.removeMarker();
    for (let iteration = 0; iteration < 100 && closeCalls === 0; iteration++) await settle(1);
    assert.equal(closeCalls, 1, "the followed logout is tearing down runtimes");
    let settled = false;
    command = fixture.coordinator.performCommandLogout(fixture.ctx).then(result => {
      settled = true;
      return result;
    });
    await settle(10);
    assert.equal(settled, false, "the explicit logout must wait for the followed logout");
    assert.equal(closeCalls, 1, "the explicit logout must not start its own teardown");
    closing.resolve();
    const result = await command;
    assert.equal(closeCalls, 2, "the explicit logout proceeds after the followed logout");
    assert.equal(result.ompMarker, "absent");
  } finally {
    closing.resolve();
    await command?.catch(() => undefined);
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a credential disable forwarded by another host prevents destructive logout", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(keychain, "present", async () => false);
  const fixture = authCoordinatorFixture();
  const coordinator = fixture.coordinator;
  coordinator.watchOmpCredentials(fixture.ctx, {});
  coordinator.watchOmpCredentials({ ...fixture.ctx }, {});
  fixture.storeMarker();
  coordinator.handleCredentialDisabled({ provider: "antigravity-acp-provider" });
  fixture.removeMarker();
  t.mock.timers.tick(logoutFollow.delayMs);
  await settleAsync();
  assert.equal(fixture.logoutCallCount(), 0, "soft-disable must preserve the saved login");

  fixture.storeMarker();
  coordinator.handleCredentialDisabled({ provider: "another-provider" });
  fixture.removeMarker();
  t.mock.timers.tick(logoutFollow.delayMs);
  await settleAsync();
  assert.equal(fixture.logoutCallCount(), 1, "another provider's disable must not suppress real logout");
  assert.equal(fixture.followedNotices().length, 1);
});

test("a stale marker removed during a fresh login schedules no followed logout", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  let releaseClose: () => void = () => {};
  const closing = new Promise<void>(resolve => { releaseClose = resolve; });
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture({ closeAllRuntimes: () => closing });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      const login = fixture.coordinator.beginFreshGoogleLogin();
      // OMP removes the stale marker while the browser sign-in is still running.
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.logoutCallCount(), 0, "the stale marker removal must not finish a logout");
      assert.equal(fixture.followedNotices().length, 0);
      releaseClose();
      await login;
      assert.equal(fixture.logoutCallCount(), 1, "the fresh login logs out exactly once");
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a stale marker removed while the sign-in runs schedules no followed logout", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture();
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      const attempt = await fixture.coordinator.beginFreshGoogleLogin();
      const baseline = fixture.logoutCallCount();
      // OMP drops the stale marker while the browser sign-in is still running.
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.logoutCallCount(), baseline, "the sign-in must not be cancelled");
      assert.equal(fixture.followedNotices().length, 0);
      // The completed sign-in clears the suppression: a later explicit logout follows.
      fixture.coordinator.noteLoginSucceeded(attempt);
      fixture.storeMarker();
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.logoutCallCount(), baseline + 1);
      assert.equal(fixture.followedNotices().length, 1);
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("cancel after command logout preserves the known absent marker without a watcher", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  const originalRetryMs = logoutFollow.removalRetryMs;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture({ watchableCredentials: false });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      await fixture.coordinator.performCommandLogout(fixture.ctx);
      assert.equal(fixture.coordinator.apiKeyFallback, false);
      const attempt = await fixture.coordinator.beginFreshGoogleLogin();
      fixture.coordinator.cancelFreshGoogleLogin(attempt);
      assert.equal(fixture.coordinator.apiKeyFallback, false,
        "the command's own confirmed logout must survive a later cancelled login");
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a soft-disable with a retained marker expires before a later real logout", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  const originalDelayMs = logoutFollow.delayMs;
  const originalDisabledMs = logoutFollow.disabledSuppressionMs;
  logoutFollow.delayMs = 5;
  logoutFollow.disabledSuppressionMs = 10;
  try {
    const fixture = authCoordinatorFixture();
    fixture.coordinator.watchOmpCredentials(fixture.ctx);
    fixture.storeMarker();
    fixture.emit("credential_disabled", { provider: "antigravity-acp-provider" });
    await settle(20);
    fixture.removeMarker();
    await settle(30);
    assert.equal(fixture.coordinator.apiKeyFallback, false);
    assert.equal(fixture.followedNotices().length, 1,
      "an unrelated automatic disable must not permanently disable real logout handling");
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.disabledSuppressionMs = originalDisabledMs;
  }
});

test("cancelling an external login permits a later real logout", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture();
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      const attempt = await fixture.coordinator.beginFreshGoogleLogin();
      fixture.coordinator.cancelFreshGoogleLogin(attempt);
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.coordinator.apiKeyFallback, false);
      assert.equal(fixture.followedNotices().length, 1);
      assert.equal(fixture.logoutCallCount(), 2);
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a stale login cancellation preserves the active attempt's suppression", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { t.mock.timers.reset(); });
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  let releaseSecondClose: () => void = () => {};
  const secondClosing = new Promise<void>(resolve => { releaseSecondClose = resolve; });
  let secondLogin: Promise<FreshGoogleLoginAttempt> | undefined;
  try {
    await withTempGeminiHome(async () => {
      let closeCalls = 0;
      const fixture = authCoordinatorFixture({
        closeAllRuntimes: async () => {
          closeCalls++;
          if (closeCalls === 2) await secondClosing;
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      // Attempt A finished preparing but its browser flow has not settled.
      const firstAttempt = await fixture.coordinator.beginFreshGoogleLogin();
      // Attempt B is now the active fresh login, waiting in its own teardown.
      secondLogin = fixture.coordinator.beginFreshGoogleLogin();
      // A late rejection from A must not cancel B's marker-removal suppression.
      fixture.coordinator.cancelFreshGoogleLogin(firstAttempt);
      fixture.removeMarker();
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(fixture.logoutCallCount(), 1,
        "the stale cancellation must not start a followed logout during attempt B");
      assert.equal(fixture.followedNotices().length, 0);
      releaseSecondClose();
      await secondLogin;
      assert.equal(fixture.logoutCallCount(), 2, "attempt B still performs its own logout");
    });
  } finally {
    releaseSecondClose();
    await secondLogin?.catch(() => undefined);
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a stale login success and duplicate terminal preserve the active attempt's suppression", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { t.mock.timers.reset(); });
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  let releaseSecondClose: () => void = () => {};
  const secondClosing = new Promise<void>(resolve => { releaseSecondClose = resolve; });
  let secondLogin: Promise<FreshGoogleLoginAttempt> | undefined;
  try {
    await withTempGeminiHome(async () => {
      let closeCalls = 0;
      const fixture = authCoordinatorFixture({
        closeAllRuntimes: async () => {
          closeCalls++;
          if (closeCalls === 2) await secondClosing;
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      const firstAttempt = await fixture.coordinator.beginFreshGoogleLogin();
      secondLogin = fixture.coordinator.beginFreshGoogleLogin();
      fixture.coordinator.noteLoginSucceeded(firstAttempt);
      fixture.coordinator.cancelFreshGoogleLogin(firstAttempt);
      fixture.removeMarker();
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(fixture.logoutCallCount(), 1,
        "late success and a duplicate terminal must not expose attempt B to a stale logout");
      assert.equal(fixture.followedNotices().length, 0);
      releaseSecondClose();
      const secondAttempt = await secondLogin;
      assert.equal(fixture.logoutCallCount(), 2, "attempt B still performs its own logout");
      fixture.coordinator.noteLoginSucceeded(secondAttempt);
      fixture.storeMarker();
      fixture.removeMarker();
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(fixture.logoutCallCount(), 3, "the real final success re-enables later logout handling");
      assert.equal(fixture.followedNotices().length, 1);
    });
  } finally {
    releaseSecondClose();
    await secondLogin?.catch(() => undefined);
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a failed preparation keeps a newer attempt's flags intact", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { t.mock.timers.reset(); });
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  let failFirstPreparation = false;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  let releaseFirstClose: () => void = () => {};
  const firstClosing = new Promise<void>(resolve => { releaseFirstClose = resolve; });
  let firstLogin: Promise<FreshGoogleLoginAttempt> | undefined;
  let secondLogin: Promise<FreshGoogleLoginAttempt> | undefined;
  try {
    await withTempGeminiHome(async () => {
      let closeCalls = 0;
      const fixture = authCoordinatorFixture({
        closeAllRuntimes: async () => {
          closeCalls++;
          if (closeCalls === 1) await firstClosing;
        },
        clearCredentials: request => {
          if (request?.kind === "login" && failFirstPreparation) throw new Error("synthetic first preparation failure");
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      firstLogin = fixture.coordinator.beginFreshGoogleLogin();
      for (let iteration = 0; iteration < 64 && closeCalls !== 1; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(closeCalls, 1, "attempt A is inside preparation");
      secondLogin = fixture.coordinator.beginFreshGoogleLogin();
      const secondAttempt = await secondLogin;
      failFirstPreparation = true;
      releaseFirstClose();
      await assert.rejects(firstLogin!, /synthetic first preparation failure/);
      fixture.removeMarker();
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(fixture.logoutCallCount(), 2,
        "the failed older preparation must leave only the two begin logouts");
      assert.equal(fixture.followedNotices().length, 0);
      fixture.coordinator.noteLoginSucceeded(secondAttempt);
    });
  } finally {
    failFirstPreparation = false;
    releaseFirstClose();
    await firstLogin?.catch(() => undefined);
    await secondLogin?.catch(() => undefined);
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("an earlier success prevents a later cancellation from restoring stale suppression", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { t.mock.timers.reset(); });
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture();
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      fixture.emit("credential_disabled", { provider: "antigravity-acp-provider" });
      const firstAttempt = await fixture.coordinator.beginFreshGoogleLogin();
      const secondAttempt = await fixture.coordinator.beginFreshGoogleLogin();
      fixture.coordinator.noteLoginSucceeded(firstAttempt);
      fixture.coordinator.cancelFreshGoogleLogin(secondAttempt);
      fixture.removeMarker();
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(fixture.logoutCallCount(), 3,
        "success followed by cancellation must not restore the pre-login suppression");
      assert.equal(fixture.followedNotices().length, 1);
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("an earlier success prevents a later preparation failure from restoring stale suppression", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => { t.mock.timers.reset(); });
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  let failSecondPreparation = false;
  keychain.present = async () => false;
  keychain.remove = async () => true;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  let releaseSecondClose: () => void = () => {};
  const secondClosing = new Promise<void>(resolve => { releaseSecondClose = resolve; });
  let secondLogin: Promise<FreshGoogleLoginAttempt> | undefined;
  try {
    await withTempGeminiHome(async () => {
      let closeCalls = 0;
      const fixture = authCoordinatorFixture({
        closeAllRuntimes: async () => {
          closeCalls++;
          if (closeCalls === 2) await secondClosing;
        },
        clearCredentials: request => {
          if (request?.kind === "login" && failSecondPreparation) throw new Error("synthetic second preparation failure");
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      fixture.emit("credential_disabled", { provider: "antigravity-acp-provider" });
      const firstAttempt = await fixture.coordinator.beginFreshGoogleLogin();
      secondLogin = fixture.coordinator.beginFreshGoogleLogin();
      for (let iteration = 0; iteration < 64 && closeCalls !== 2; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(closeCalls, 2, "attempt B is inside preparation");
      fixture.coordinator.noteLoginSucceeded(firstAttempt);
      failSecondPreparation = true;
      releaseSecondClose();
      await assert.rejects(secondLogin!, /synthetic second preparation failure/);
      failSecondPreparation = false;
      fixture.removeMarker();
      for (let iteration = 0; iteration < 16; iteration++) {
        t.mock.timers.tick(1);
        await Promise.resolve();
      }
      assert.equal(fixture.logoutCallCount(), 3,
        "success followed by failed preparation must not restore the pre-login suppression");
      assert.equal(fixture.followedNotices().length, 1);
    });
  } finally {
    failSecondPreparation = false;
    releaseSecondClose();
    await secondLogin?.catch(() => undefined);
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a refused fresh login restores suppression so a later logout still follows", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  let entry = true;
  let refuseLogin = true;
  keychain.present = async () => entry;
  keychain.remove = async () => {
    entry = false;
    return true;
  };
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture({
        clearCredentials: request => {
          if (request?.kind === "login" && refuseLogin) throw new Error("Unable to clear the isolated profile");
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      await assert.rejects(fixture.coordinator.beginFreshGoogleLogin(),
        /Unable to clear the isolated profile/);
      assert.equal(fixture.logoutCallCount(), 1, "the refused login still tore down the runtimes");
      // An explicit OMP logout after the refused login must still be followed.
      refuseLogin = false;
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.logoutCallCount(), 2);
      assert.equal(entry, true, "the followed logout must not touch the legacy keychain entry");
      assert.equal(fixture.followedNotices().length, 1);
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("a refused fresh login keeps an unrelated suppression instead of clearing it", async () => {
  const originalPresent = keychain.present;
  const originalRemove = keychain.remove;
  const originalDelayMs = logoutFollow.delayMs;
  const originalRetryMs = logoutFollow.removalRetryMs;
  keychain.present = async () => true;
  keychain.remove = async () => undefined;
  logoutFollow.delayMs = 5;
  logoutFollow.removalRetryMs = 0;
  try {
    await withTempGeminiHome(async () => {
      const fixture = authCoordinatorFixture({
        clearCredentials: request => {
          if (request?.kind === "login") throw new Error("Unable to clear the isolated profile");
        },
      });
      fixture.coordinator.watchOmpCredentials(fixture.ctx);
      fixture.storeMarker();
      // OMP soft-disabled the provider (for example invalid_grant) before the login.
      fixture.emit("credential_disabled", { provider: "antigravity-acp-provider" });
      await assert.rejects(fixture.coordinator.beginFreshGoogleLogin(),
        /Unable to clear the isolated profile/);
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.followedNotices().length, 0,
        "a blanket reset would erase the pre-existing suppression");
      assert.equal(fixture.logoutCallCount(), 1);
      // That suppression is single-use; the next explicit logout is followed.
      keychain.present = async () => false;
      fixture.storeMarker();
      fixture.removeMarker();
      await settle(30);
      assert.equal(fixture.logoutCallCount(), 2);
      assert.equal(fixture.followedNotices().length, 1);
    });
  } finally {
    keychain.present = originalPresent;
    keychain.remove = originalRemove;
    logoutFollow.delayMs = originalDelayMs;
    logoutFollow.removalRetryMs = originalRetryMs;
  }
});

test("credential removal refuses to run while an owned ACP process is alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const connection = {
      process: { alive: true, exited: new Promise(() => {}) },
    } as unknown as TierConnection;
    const fixture = authCoordinatorFixture({ connections: new Set([connection]) });
    const pending = fixture.coordinator.removeCredentialsDurably();
    await Promise.resolve();
    t.mock.timers.tick(10_000);
    await assert.rejects(pending, /still running; credentials were not removed/);
  } finally {
    t.mock.timers.reset();
  }
});

test("removeOmpCredentialRecord removes an API-key-only OMP credential", async () => {
  const removed: string[] = [];
  const lookups: Array<string | undefined> = [];
  const ctx = {
    ui: { notify() {} },
    sessionManager: { getSessionId: () => "session-1" },
    modelRegistry: {
      authStorage: {
        credentials: {
          getOAuth: () => undefined,
          remove: async (provider: string) => { removed.push(provider); },
        },
        getApiKey: async (_provider: string, sessionId?: string) => {
          lookups.push(sessionId);
          return "omp-stored-key";
        },
      },
    },
  } as unknown as OmpCommandContext;
  assert.equal(await removeOmpCredentialRecord(ctx), "removed");
  assert.deepEqual(lookups, ["session-1"]);
  assert.deepEqual(removed, ["antigravity-acp-provider"]);
  const empty = {
    ui: { notify() {} },
    modelRegistry: {
      authStorage: {
        credentials: { getOAuth: () => undefined, remove: async () => {} },
        getApiKey: async () => undefined,
      },
    },
  } as unknown as OmpCommandContext;
  assert.equal(await removeOmpCredentialRecord(empty), "absent");
});

test("a live login lock from another process blocks a second login", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-lock-"));
  try {
    await fs.writeFile(path.join(dir, "login-in-progress.json"), JSON.stringify({
      pid: process.ppid,
      token: "other-process",
      startedAt: Date.now() - 11 * 60_000,
    }));
    let closes = 0;
    const fixture = authCoordinatorFixture({
      stateDir: dir,
      closeAllRuntimes: async () => { closes++; },
    });
    await assert.rejects(fixture.coordinator.beginFreshGoogleLogin(), /Another OMP session is already signing in/);
    assert.equal(closes, 0, "the blocked login must not close runtimes");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("sibling OmpAuthCoordinator in the same process cannot steal an active login lock", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-auth-sibling-lock-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const first = authCoordinatorFixture({ stateDir: dir });
  const second = authCoordinatorFixture({ stateDir: dir });
  const lockFile = path.join(dir, "login-in-progress.json");
  const attempt = await first.coordinator.beginFreshGoogleLogin();
  try {
    const before = await fs.readFile(lockFile, "utf8");
    await assert.rejects(second.coordinator.beginFreshGoogleLogin(), /Another OMP session is already signing in/);
    assert.equal(await fs.readFile(lockFile, "utf8"), before);
  } finally {
    first.coordinator.cancelFreshGoogleLogin(attempt);
  }
  assert.throws(() => fs.accessSync(lockFile));
});
