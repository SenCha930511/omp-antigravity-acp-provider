import { execFile } from "node:child_process";
import type { Message } from "@earendil-works/pi-ai";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  inspectAntigravityAuth,
  isAntigravityLoggedOut,
  resolveAntigravityAccountCliTokenSource,
  resolveAntigravityAcpDirectory,
} from "./runtime.mjs";
import { legacyGeminiHomeFromEnv, legacyGlobalFileLoginPresent, type AccountStore } from "./account-store.ts";
import type { AntigravityAuthHealth } from "./runtime/acp/antigravity.ts";
import { FORCE_FILE_STORAGE_ENV, KEYCHAIN_ACCOUNT, KEYCHAIN_SERVICE } from "./runtime/acp/credential-storage.ts";
import { parseAccountAuthMarker } from "./runtime/constants.ts";
import type { RuntimeLaunchSource } from "./runtime/launch.ts";
import { createSecretService, runSecretTool } from "./secret-service.ts";
import type { TierConnection } from "./tier-connection.ts";
import { redactSensitiveText } from "./redact.ts";

export const MARKER = "pi-antigravity-acp:managed-by-antigravity";

const execFileAsync = promisify(execFile);

// The real /usr/bin/security subprocess boundary, with its own binary
// parameter so tests can drive a stub executable through the same code path.
// Captured stderr is matched in memory only; it is never logged or persisted.
export function runSecurity(args: string[], bin = "/usr/bin/security"): Promise<void> {
  return execFileAsync(bin, args, { timeout: 3000 }).then(() => undefined);
}

// errSecItemNotFound reaches the caller as exit code 44 (OSStatus -25300
// truncated to 8 bits). The stderr wording separates it from any other
// OSStatus whose truncated code also lands on 44.
function isConfirmedMissing(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const detail = error as { killed?: unknown; signal?: unknown; code?: unknown; stderr?: unknown };
  return detail.killed !== true && detail.signal == null && detail.code === 44
    && typeof detail.stderr === "string" && /could not be found/.test(detail.stderr);
}

export { KEYCHAIN_SERVICE };
// Legacy global keychain accounts. Isolated profiles store credentials in files;
// these platform entries are only inspected by legacy detection/diagnostics and
// removed by an explicit `logout --global`.
export const KEYCHAIN_ACCOUNTS = [KEYCHAIN_ACCOUNT, "antigravity-unified", "antigravity"] as const;

export interface CmdKeyExecOptions {
  timeout: number;
  windowsHide: boolean;
}

export function runCmdKey(
  args: string[],
  bin = "cmdkey",
  exec: (file: string, args: readonly string[], options: CmdKeyExecOptions) => Promise<{ stdout: string | Buffer }> = execFileAsync,
): Promise<string> {
  return exec(bin, args, { timeout: 3000, windowsHide: true }).then(result => String(result.stdout));
}

export function createKeychain(
  run: (args: string[]) => Promise<void>,
  platform: NodeJS.Platform = process.platform,
  runWindows: (args: string[]) => Promise<string> = runCmdKey,
) {
  const check = async (args: string[], failure: string): Promise<boolean | undefined> => {
    if (platform !== "darwin") return undefined;
    try {
      await run(args);
      return true;
    } catch (error) {
      if (isConfirmedMissing(error)) return false;
      throw new Error(failure);
    }
  };
  const argsFor = (command: "find-generic-password" | "delete-generic-password", account: string): string[] =>
    [command, "-s", KEYCHAIN_SERVICE, "-a", account];
  const macEntryPresent = (account: string) =>
    check(argsFor("find-generic-password", account), "Unable to inspect the Antigravity keychain entry");
  const present = async (account?: typeof KEYCHAIN_ACCOUNTS[number]): Promise<boolean | undefined> => {
    if (platform === "win32") {
      const accounts = account !== undefined ? [account] : KEYCHAIN_ACCOUNTS;
      for (const candidate of accounts) {
        const target = `target=${KEYCHAIN_SERVICE}:${candidate}`;
        try {
          const stdout = await runWindows([`/list:LegacyGeneric:${target}`]);
          // `cmdkey /list` echoes the queried target in its header even when
          // nothing is stored, so a substring test reported a login that was
          // not there and made every later ACP step believe it was signed in.
          // A stored item repeats the target inside its own credential block.
          if (stdout.split(target).length > 2) return true;
        } catch {
          // A failed probe cannot prove absence. Callers must fail closed
          // instead of treating an unreachable Credential Manager as logged out.
          return undefined;
        }
      }
      return false;
    }
    if (platform !== "darwin") return undefined;
    if (account !== undefined) return macEntryPresent(account);
    for (const candidate of KEYCHAIN_ACCOUNTS) {
      if (await macEntryPresent(candidate)) return true;
    }
    return false;
  };
  const remove = async (): Promise<boolean | undefined> => {
    if (platform === "win32") {
      let removed = false;
      for (const account of KEYCHAIN_ACCOUNTS) {
        const target = `target=${KEYCHAIN_SERVICE}:${account}`;
        try {
          await runWindows([`/delete:LegacyGeneric:${target}`]);
          removed = true;
        } catch {
          // `removeStoreDurably` verifies the store afterwards; an entry that
          // never existed is an idempotent success, a failed delete is not.
        }
      }
      return removed;
    }
    if (platform !== "darwin") return undefined;
    let removed = false;
    for (const account of KEYCHAIN_ACCOUNTS) {
      if (await check(argsFor("delete-generic-password", account), "Unable to remove the Antigravity keychain entry")) removed = true;
    }
    return removed;
  };
  return {
    applicable: platform === "darwin" || platform === "win32",
    // Check existence only: the item's ACL does not authorize the security
    // CLI, so a `find-generic-password -w` would pop the macOS keychain
    // password dialog. Attribute-only lookups stay prompt-free.
    present,
    // All accounts are cleared so a later channel switch cannot revive a
    // previous login.
    remove,
  };
}

// Platform credential stores are legacy-only: default profile login,
// inference readiness, local logout and the OMP /logout follow-up never call
// them. Only legacy global login detection, diagnostics and explicit
// `logout --global` cleanup may probe or remove these entries.
export const keychain = createKeychain(runSecurity);

// The Linux Secret Service item behind the same mutable boundary as the macOS
// keychain, so offline command tests never reach the user's real keyring.
export const secretService = createSecretService(runSecretTool);

function emailFromTokenJson(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { id_token?: unknown } | null;
    const idToken = parsed?.id_token;
    if (typeof idToken !== "string" || !idToken.includes(".")) return undefined;
    const claims = JSON.parse(Buffer.from(idToken.split(".")[1]!, "base64url").toString("utf8")) as { email?: unknown };
    return typeof claims.email === "string" && claims.email.includes("@") ? claims.email : undefined;
  } catch { return undefined; }
}

// The agy CLI stores the non-secret account claim at the top level of its file
// token instead of inside an id_token.
function emailFromCliTokenJson(raw: string): string | undefined {
  try {
    const parsed = JSON.parse(raw) as { id_token_email?: unknown } | null;
    const email = parsed?.id_token_email;
    return typeof email === "string" && email.includes("@") ? email : undefined;
  } catch { return undefined; }
}

// Account/login callers may inspect both stores. Quota must use the store
// belonging to the selected runtime, even if the other one has a valid login.
export async function antigravityAccountEmail(source?: "cli" | "managed" | "managed-acp", home?: string): Promise<string | undefined> {
  const directories = home
    ? [path.join(home, "antigravity-acp"), path.join(home, ".gemini", "antigravity-acp")]
    : [resolveAntigravityAcpDirectory()];
  if (source === undefined || source === "managed-acp") {
    for (const directory of directories) {
      try {
        const fileEmail = emailFromTokenJson(fs.readFileSync(path.join(directory, "acp_token.json"), "utf8"));
        if (fileEmail) return fileEmail;
      } catch { /* no token file */ }
    }
  }
  if (source === undefined || source === "cli" || source === "managed") {
    const files = directories.map(directory => path.join(directory, "antigravity-oauth-token"));
    if (home) files.push(resolveAntigravityAccountCliTokenSource(home));
    for (const file of files) {
      try {
        const cliEmail = emailFromCliTokenJson(fs.readFileSync(file, "utf8"));
        if (cliEmail) return cliEmail;
      } catch { /* no token file */ }
    }
  }
  if (home) return undefined;
  return source === "cli" ? undefined : await secretService.accountEmail?.();
}

// Timing knobs for following OMP-side logouts; mutable so offline tests can
// run the delayed detection and the removal verification without real waits.
export const logoutFollow = {
  delayMs: 500, retryMs: 15_000, removalRetryMs: 400, disabledSuppressionMs: 30_000,
};

// Shared wording for both logout confirmations (direct command and the
// follow-up that finishes a logout OMP started).
export function formatLogoutSummary(options: {
  keychainRemoved: boolean | undefined;
  keyringRemoved: boolean | undefined;
  ompMarker?: "removed" | "absent" | "unavailable";
  followed?: boolean;
}): string {
  const keychainName = process.platform === "win32" ? "the Windows Credential Manager entry" : "the macOS keychain entry";
  const cleared = ["Google credentials", "saved ACP sessions"];
  if (options.keychainRemoved === true) cleared.push(keychainName);
  if (options.keyringRemoved === true) cleared.push("the system keyring entry");
  if (options.ompMarker === "removed") cleared.push("the OMP marker record");
  const list = cleared.slice(0, -1).join(", ") + " and " + cleared[cleared.length - 1];
  return `${options.followed ? "Antigravity ACP: finished the logout OMP started — " : "Antigravity ACP: logged out — "}${list} cleared.` +
    (options.ompMarker === "unavailable" ? " The OMP marker record could not be removed; run /logout to drop it." : "") +
    (options.keychainRemoved === false ? ` ${keychainName[0]!.toUpperCase()}${keychainName.slice(1)} was not present or not removable.` : "") +
    (options.keyringRemoved === false ? " The system keyring entry was not present or not removable." : "");
}

// ACP auth health plus the legacy Linux Secret Service fallback. The ACP server
// reads the system keyring before its file store, so for legacy diagnostics a
// present keyring item is a complete local login even when no acp_token.json
// exists. Isolated profiles pass includeKeyring:false and inspect only files. A
// keyring probe that cannot reach the service (undefined) leaves the file-based
// health untouched: it is neither a stored credential nor a confirmed absence.
export interface AcpAuthHealth extends AntigravityAuthHealth {
  keyring?: boolean;
}

interface RawAuthHealth {
  status?: unknown;
  authType?: unknown;
  tokenFile?: unknown;
  settingsFile?: unknown;
}

function authStatusOf(value: unknown): AntigravityAuthHealth["status"] | undefined {
  switch (value) {
    case "api-key-env":
    case "oauth-refreshable":
    case "gcp-adc":
    case "configured-not-authenticated":
    case "corrupt":
    case "missing":
      return value;
    default:
      return undefined;
  }
}

export async function inspectAcpAuth(
  directory?: string,
  env: NodeJS.ProcessEnv = process.env,
  options: { includeKeyring?: boolean } = {},
): Promise<AcpAuthHealth> {
  // The directory and the credential environment must describe the same child
  // process: an explicit GEMINI_HOME relocates both the token file and the store.
  const base: RawAuthHealth = inspectAntigravityAuth(directory ?? resolveAntigravityAcpDirectory(env), env);
  const status = authStatusOf(base.status);
  if (!status) throw new Error("Unable to inspect the Antigravity credential store");
  const health: AcpAuthHealth = {
    status,
    tokenFile: base.tokenFile === true,
    settingsFile: base.settingsFile === true,
    ...(typeof base.authType === "string" ? { authType: base.authType } : {}),
  };
  // An API key or a refreshable token file is a complete login on its own. A
  // corrupt or unauthenticated file store must still fall through for legacy
  // diagnostics: the ACP server reads the keyring first, so a valid keyring
  // login remains visible. Isolated profiles pass includeKeyring: false.
  if (status === "api-key-env" || status === "oauth-refreshable" || status === "gcp-adc") return health;
  if (options.includeKeyring === false) return health;
  if ((await secretService.present()) !== true) return health;
  return { ...health, status: "oauth-refreshable", authType: health.authType ?? "oauth-personal", keyring: true };
}

export interface AuthReadyOptions {
  /** Isolated profile home: inspect only its file store and never the global keychain. */
  primaryHome?: string;
  env?: NodeJS.ProcessEnv;
}

export async function authReady(
  getSource?: () => RuntimeLaunchSource | Promise<RuntimeLaunchSource>,
  options: AuthReadyOptions = {},
): Promise<boolean> {
  if (options.primaryHome) {
    const health = await inspectAcpAuth(
      path.join(options.primaryHome, "antigravity-acp"),
      options.env ?? process.env,
      { includeKeyring: false },
    );
    return health.status === "api-key-env" || health.status === "oauth-refreshable" || health.status === "gcp-adc";
  }
  // Legacy global readiness for hosts without an isolated profile; production
  // inference and commands pass primaryHome and never probe platform stores.
  const health = await inspectAcpAuth();
  if (health.status === "api-key-env" || health.status === "oauth-refreshable" || health.status === "gcp-adc") return true;
  if (await getSource?.() !== "managed-acp") return (await keychain.present()) === true;
  if (health.authType !== "oauth-personal" || isAntigravityLoggedOut()) return false;
  // The registry server accepts these values case-insensitively for its file backend.
  if (/^(?:1|true|yes)$/i.test(process.env[FORCE_FILE_STORAGE_ENV] ?? "")) return false;
  return (await keychain.present(KEYCHAIN_ACCOUNT)) === true;
}

/** Local detection of a legacy global login (file tokens, GCP ADC, keychain or
 * Secret Service presence). Secret values are never returned or logged. */
export async function legacyGlobalLoginDetected(accountStore?: AccountStore): Promise<boolean> {
  const fileLogin = accountStore
    ? accountStore.legacyFileLoginPresent()
    : legacyGlobalFileLoginPresent(legacyGeminiHomeFromEnv());
  if (fileLogin) return true;
  try {
    if ((await keychain.present()) === true) return true;
  } catch { /* An unavailable platform store is not a detected login. */ }
  try {
    return (await secretService.present()) === true;
  } catch {
    return false;
  }
}

type OmpLogin = "absent" | "other" | { accountId?: string };

interface OmpCredentialStore {
  getOAuth?: (provider: string) => { refresh?: string; email?: string; authorizedAt?: number; accountId?: string } | undefined;
  list?: (provider: string) => readonly { credential: { type: string; refresh?: string; access?: string } }[];
  remove?: (provider: string) => Promise<void>;
  onGeneration?: (listener: () => void) => () => void;
}

export interface OmpTreeEntry {
  readonly type: string;
  readonly id: string;
  readonly parentId: string | null;
  readonly message?: Message;
}

export interface OmpCommandContext {
  ui: {
    notify: (text: string, level?: string) => void;
    input?: (message: string, placeholder?: string, options?: { secret?: boolean }) => Promise<string | undefined>;
    select?: (title: string, options: string[]) => Promise<string>;
  };
  sessionManager?: {
    getSessionId?: () => string | undefined;
    getSessionFile?: () => string | undefined;
    getLeafId?: () => string | null;
    getEntry?: (id: string) => OmpTreeEntry | undefined;
    getBranch?: (fromId?: string) => readonly OmpTreeEntry[];
  };
  modelRegistry?: {
    refreshProvider?: (provider: string, mode?: string) => Promise<void>;
    authStorage?: {
      credentials?: OmpCredentialStore;
      getApiKey?: (provider: string, sessionId?: string) => Promise<string | undefined> | string | undefined;
      keys?: {
        describe?: (provider: string, sessionId?: string) => string | undefined;
      };
    };
  };
}

function ompCredentialStore(ctx: OmpCommandContext | undefined): OmpCredentialStore | undefined {
  return ctx?.modelRegistry?.authStorage?.credentials;
}

// OMP stores only the non-secret marker credential. Read it defensively:
// the model registry surface is host version dependent and absent in tests.
export function ompCredentialSummary(ctx: OmpCommandContext | undefined) {
  try {
    const stored = ompCredentialStore(ctx)?.getOAuth?.("antigravity-acp-provider");
    if (!stored) return { present: false };
    return {
      present: true,
      record: stored.refresh === MARKER ? "non-secret managed marker" : "oauth credential",
      email: typeof stored.email === "string" && stored.email ? stored.email : undefined,
      authorizedAt: typeof stored.authorizedAt === "number" ? new Date(stored.authorizedAt).toISOString() : undefined,
    };
  } catch (error: unknown) {
    return { present: undefined, error: redactSensitiveText(error instanceof Error ? error.message : String(error)) };
  }
}

// Removes OMP's stored marker record so one command completes the logout.
export async function removeOmpCredentialRecord(ctx: OmpCommandContext | undefined): Promise<"removed" | "absent" | "unavailable"> {
  try {
    const credentials = ompCredentialStore(ctx);
    if (!credentials?.remove || !credentials.getOAuth) return "unavailable";
    let hasApiKey = false;
    try {
      const sessionId = ctx?.sessionManager?.getSessionId?.();
      const apiKey = await ctx?.modelRegistry?.authStorage?.getApiKey?.("antigravity-acp-provider", sessionId);
      hasApiKey = typeof apiKey === "string" && apiKey.trim().length > 0;
    } catch {}
    if (!credentials.getOAuth("antigravity-acp-provider") && !hasApiKey) return "absent";
    await credentials.remove("antigravity-acp-provider");
    try { await ctx?.modelRegistry?.refreshProvider?.("antigravity-acp-provider", "online"); } catch { /* advisory only */ }
    return "removed";
  } catch { return "unavailable"; }
}

/** Login cleanup is scoped to the profile being signed in. A local logout
 * clears every adapter-owned profile and account; `global: true` also removes
 * the legacy global ACP tree and agy CLI token. */
export type CredentialClearRequest =
  | { readonly kind: "login"; readonly accountId?: string }
  | { readonly kind: "logout"; readonly global?: boolean };

export interface AuthCoordinatorDeps {
  pi?: {
    on: (name: string, handler: (event: unknown, ctx: OmpCommandContext) => unknown) => void;
  };
  connections: Set<TierConnection>;
  stateDir?: string;
  isPoolBusy: () => boolean;
  logoutAllRuntimes: () => Promise<void>;
  /** Clear saved ACP sessions. The coordinator re-checks OMP's logout marker
   * before and after this await before touching credentials. */
  clearSessions: () => Promise<void>;
  /** Remove local profile/account token files (and legacy global files for a
   * global logout) after the coordinator's marker guard. */
  clearCredentials: (request?: CredentialClearRequest) => void;
  /** Clear a scoped account's logout marker after its login succeeds. */
  clearAccountLogoutMarker?: (accountId: string) => void;
  /** Clear the primary profile's logout markers after its login succeeds. */
  clearPrimaryLogoutMarker?: () => void;
  closeAllRuntimes: () => Promise<void>;
  /** Stop any shared ACP daemon for this stateDir before deleting credentials. */
  stopSharedDaemons?: () => Promise<void>;
  onSyncProvider: () => void;
  /** Drop account-scoped catalog state after login/logout. */
  onCatalogInvalidate?: () => void;
}

const freshGoogleLoginBrand = Symbol("fresh google login attempt");

export type FreshGoogleLoginAttempt = {
  readonly [freshGoogleLoginBrand]: true;
  readonly accountId?: string;
};

type CommandLogoutResult = {
  keychainRemoved: boolean | undefined;
  keyringRemoved: boolean | undefined;
  ompMarker: "removed" | "absent" | "unavailable";
};

export interface CommandAuthCoordinator {
  watchOmpCredentials(ctx: OmpCommandContext | undefined): void;
  beginFreshGoogleLogin(accountId?: string, tried?: ReadonlySet<string>): Promise<FreshGoogleLoginAttempt>;
  noteLoginSucceeded(attempt: FreshGoogleLoginAttempt): void;
  cancelFreshGoogleLogin(attempt: FreshGoogleLoginAttempt): void;
  performCommandLogout(ctx: OmpCommandContext, options?: { global?: boolean }): Promise<CommandLogoutResult>;
}

const DEFAULT_HOST_KEY = Symbol("default auth host");
const activeLoginLockTokens = new Set<string>();

interface CredentialStore {
  applicable: boolean;
  present: () => Promise<boolean | undefined>;
  remove: () => Promise<boolean | undefined>;
}

// Clear one credential store and verify it. An entry that is already gone is an
// idempotent success; a store whose availability is unknown is never deleted
// blind and never certified; a removal that claims success but leaves the item
// in place is retried and then reported as unconfirmed.
async function removeStoreDurably(
  store: CredentialStore,
  shouldContinue: () => boolean,
): Promise<boolean | undefined> {
  if (!store.applicable) return undefined;
  let foundPresent = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (!shouldContinue()) return foundPresent ? false : undefined;
    const present = await store.present();
    if (present === false) return true;
    if (present === undefined) return foundPresent ? false : undefined;
    foundPresent = true;
    // A marker/new login can appear while present() is in flight. Do not
    // delete the entry that appeared after the probe started.
    if (!shouldContinue()) return false;
    const removed = await store.remove();
    if (removed !== true) return false;
    await delay(logoutFollow.removalRetryMs);
  }
  if (!shouldContinue()) return false;
  return (await store.present()) === false;
}

// OMP's oauth contract has no logout hook: /logout only removes the stored
// marker credential. Watching the credential store's generation counter lets
// this adapter finish the Antigravity-side logout when OMP reports removal.
export class OmpAuthCoordinator implements CommandAuthCoordinator {
  private readonly hostContexts = new Map<object | symbol, OmpCommandContext>();
  private readonly credentialWatchers = new Map<OmpCredentialStore, () => void>();
  private watchingCredentialDisabled = false;
  private watchedLogin: OmpLogin | undefined;
  private suppressFollow = false;
  private baseSuppressFollow = false;
  private readonly activeLogins = new Set<FreshGoogleLoginAttempt>();
  private disabledUntil = 0;
  private selfLogout = false;
  // Whether registerProvider keeps the non-secret config apiKey fallback.
  apiKeyFallback = true;
  private followTimer: NodeJS.Timeout | undefined;
  private followRetry: NodeJS.Timeout | undefined;
  private followedLogout: Promise<void> | undefined;
  private loginLockToken: string | undefined;

  constructor(private readonly deps: AuthCoordinatorDeps) {}

  private get activeContext(): OmpCommandContext | undefined {
    let latest: OmpCommandContext | undefined;
    for (const ctx of this.hostContexts.values()) latest = ctx;
    return latest;
  }

  private get loginLockPath(): string | undefined {
    return this.deps.stateDir ? path.join(this.deps.stateDir, "login-in-progress.json") : undefined;
  }

  private isProcessAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; }
    catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
  }

  private readActiveLoginLock(): { pid: number; token: string; startedAt: number } | undefined {
    const file = this.loginLockPath;
    if (!file) return undefined;
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8")) as { pid?: unknown; token?: unknown; startedAt?: unknown } | null;
      if (typeof raw?.pid !== "number" || typeof raw?.token !== "string" || typeof raw?.startedAt !== "number") return undefined;
      if (!this.isProcessAlive(raw.pid)) {
        try { fs.rmSync(file, { force: true }); } catch { /* Stale lock cleanup is best effort. */ }
        return undefined;
      }
      // A live owner keeps the lock regardless of wall-clock age. A long
      // browser sign-in must not let a second OMP instance start a competing
      // login and overwrite the account.
      return { pid: raw.pid, token: raw.token, startedAt: raw.startedAt };
    } catch {
      return undefined;
    }
  }

  private acquireLoginLock(): void {
    const file = this.loginLockPath;
    if (!file) return;
    const existing = this.readActiveLoginLock();
    if (existing) {
      if (existing.pid !== process.pid || (existing.token !== this.loginLockToken && activeLoginLockTokens.has(existing.token))) {
        throw new Error("Another OMP session is already signing in to Antigravity. Complete or cancel that login first.");
      }
      if (this.loginLockToken === existing.token) return;
      try { fs.rmSync(file, { force: true }); } catch { /* Retry the atomic create once. */ }
    }
    const token = randomUUID();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.writeFileSync(file, JSON.stringify({ pid: process.pid, token, startedAt: Date.now() }), { mode: 0o600, flag: "wx" });
        this.loginLockToken = token;
        activeLoginLockTokens.add(token);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const active = this.readActiveLoginLock();
        if (active && (active.pid !== process.pid || (active.token !== this.loginLockToken && activeLoginLockTokens.has(active.token)))) {
          throw new Error("Another OMP session is already signing in to Antigravity. Complete or cancel that login first.");
        }
        if (active && active.pid === process.pid && active.token === this.loginLockToken) return;
        try { fs.rmSync(file, { force: true }); } catch { /* Retry the atomic create once. */ }
      }
    }
    throw new Error("Unable to acquire the Antigravity login lock.");
  }

  private endFreshGoogleLogin(): void {
    const file = this.loginLockPath;
    const token = this.loginLockToken;
    this.loginLockToken = undefined;
    if (token) activeLoginLockTokens.delete(token);
    if (!file || !token) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { token?: unknown } | null;
      if (parsed?.token === token) fs.rmSync(file, { force: true });
    } catch { /* Already cleared or inaccessible. */ }
  }

  private stopWatchingIfUnused(credentials: OmpCredentialStore): void {
    for (const ctx of this.hostContexts.values()) {
      if (ompCredentialStore(ctx) === credentials) return;
    }
    const unsubscribe = this.credentialWatchers.get(credentials);
    this.credentialWatchers.delete(credentials);
    unsubscribe?.();
  }

  private forgetHostContext(hostKey: object | symbol): void {
    const credentials = ompCredentialStore(this.hostContexts.get(hostKey));
    if (!this.hostContexts.delete(hostKey)) return;
    if (credentials) this.stopWatchingIfUnused(credentials);
    if (this.hostContexts.size === 0) {
      clearTimeout(this.followTimer);
      this.followTimer = undefined;
      clearTimeout(this.followRetry);
      this.followRetry = undefined;
    }
  }

  releaseHost(hostKey: object): void {
    this.forgetHostContext(hostKey);
  }

  releaseContext(ctx?: OmpCommandContext): void {
    if (ctx === undefined) {
      this.forgetHostContext(DEFAULT_HOST_KEY);
      return;
    }
    for (const [hostKey, current] of this.hostContexts) {
      if (current === ctx) this.forgetHostContext(hostKey);
    }
  }

  forHost(hostKey: object): CommandAuthCoordinator {
    return {
      watchOmpCredentials: ctx => this.watchOmpCredentials(ctx, hostKey),
      beginFreshGoogleLogin: (accountId, tried) => this.beginFreshGoogleLogin(accountId, tried),
      noteLoginSucceeded: attempt => this.noteLoginSucceeded(attempt),
      cancelFreshGoogleLogin: attempt => this.cancelFreshGoogleLogin(attempt),
      performCommandLogout: (ctx, options) => this.performCommandLogout(ctx, options),
    };
  }

  private ompOAuthState(ctx: OmpCommandContext | undefined): OmpLogin | undefined {
    try {
      const credentials = ompCredentialStore(ctx);
      if (!credentials?.getOAuth) return undefined;
      const oauth = credentials.getOAuth("antigravity-acp-provider");
      if (!oauth) return "absent";
      return oauth.refresh === MARKER ? { accountId: oauth.accountId } : "other";
    } catch { return undefined; }
  }

  private canFollowLogout(accountId: string | undefined): boolean {
    const ctx = this.activeContext;
    const state = this.ompOAuthState(ctx);
    if (state !== "other") return state === "absent";
    // Dropping the fallback can immediately re-lend the account being
    // logged out, before its files are cleared. Never erase another account
    // behind it, even if it appeared during asynchronous teardown.
    if (!accountId) return false;
    try {
      const rows = ompCredentialStore(ctx)?.list?.("antigravity-acp-provider");
      if (rows?.length !== 1) return false;
      const { credential } = rows[0];
      return credential.type === "oauth" && credential.refresh !== MARKER &&
        parseAccountAuthMarker(credential.access) === accountId;
    } catch { return false; }
  }

  private async awaitFollowedLogout(): Promise<void> {
    // A login or explicit logout must not start deleting platform credentials
    // while the logout OMP started is still doing the same work.
    while (this.followedLogout) await this.followedLogout;
  }

  private requirePlatformCredentialsRemoved(result: {
    keychainRemoved: boolean | undefined;
    keyringRemoved: boolean | undefined;
  }): void {
    if ((keychain.applicable && result.keychainRemoved !== true) || result.keyringRemoved === false) {
      throw new Error("Unable to confirm removal of the Antigravity credentials");
    }
  }

  // A dying ACP server can flush its in-memory token back to the keychain (or
  // the Secret Service) racing a plain deletion and restoring the previous
  // account. Wait for this adapter's server processes to fully exit first, then
  // remove and verify the platform stores only when an explicit global logout
  // asks for them.
  async removeCredentialsDurably(options: {
    beforeRemove?: () => void | Promise<void>;
    shouldContinue?: () => boolean;
    /** Remove the legacy global platform keychain/keyring entries. Only
     * `logout --global` sets this; isolated profile login and local logout
     * never touch them. */
    removePlatformStores?: boolean;
  } = {}): Promise<{ keychainRemoved: boolean | undefined; keyringRemoved: boolean | undefined }> {
    const shouldContinue = options.shouldContinue ?? (() => true);
    if (!shouldContinue()) return { keychainRemoved: undefined, keyringRemoved: undefined };
    const owned = [...this.deps.connections];
    const pending = owned.filter(connection => connection.process.alive)
      .map(connection => connection.process.exited.catch(() => undefined));
    if (pending.length > 0) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(pending),
          new Promise<void>(resolve => {
            timer = setTimeout(resolve, 10_000);
            timer.unref?.();
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
    if (!shouldContinue()) return { keychainRemoved: undefined, keyringRemoved: undefined };
    // A surviving ACP server can flush its token after a delete and make the
    // logout look successful while restoring the old login. Fail closed.
    if ([...this.deps.connections].some(connection => connection.process.alive)) {
      throw new Error("Antigravity ACP is still running; credentials were not removed. Close it and retry logout.");
    }
    await this.deps.stopSharedDaemons?.();
    if (!shouldContinue()) return { keychainRemoved: undefined, keyringRemoved: undefined };
    // The caller may clear file credentials here: every owned process and
    // shared daemon is now known to be gone, and a failure still prevents the
    // platform-store delete.
    await options.beforeRemove?.();
    if (!shouldContinue()) return { keychainRemoved: undefined, keyringRemoved: undefined };
    if (options.removePlatformStores !== true) return { keychainRemoved: undefined, keyringRemoved: undefined };
    const keychainRemoved = await removeStoreDurably(keychain, shouldContinue);
    if (!shouldContinue()) return { keychainRemoved, keyringRemoved: undefined };
    const keyringRemoved = await removeStoreDurably(secretService, shouldContinue);
    return { keychainRemoved, keyringRemoved };
  }

  // /login must mean a fresh Google sign-in: drop stored credentials (and this
  // process's old-account servers) so a new server cannot silently reuse the
  // saved login and keep the previous account.
  noteLoginSucceeded(attempt: FreshGoogleLoginAttempt): void {
    if (!this.activeLogins.delete(attempt)) return;
    // A completed sign-in ends the durable logout state; a failed or cancelled
    // one keeps the marker so the next token sync cannot restore the old login.
    if (attempt.accountId && attempt.accountId !== "primary") {
      try { this.deps.clearAccountLogoutMarker?.(attempt.accountId); } catch { /* Best effort: the login itself succeeded. */ }
    } else {
      try { this.deps.clearPrimaryLogoutMarker?.(); } catch { /* Best effort: the login itself succeeded. */ }
    }
    if (this.activeLogins.size > 0) {
      this.baseSuppressFollow = false;
      this.disabledUntil = 0;
      return;
    }
    this.suppressFollow = false;
    this.baseSuppressFollow = false;
    this.disabledUntil = 0;
    clearTimeout(this.followTimer);
    this.followTimer = undefined;
    clearTimeout(this.followRetry);
    this.followRetry = undefined;
    this.endFreshGoogleLogin();
    if (!this.apiKeyFallback) {
      this.apiKeyFallback = true;
      this.deps.onSyncProvider();
    }
  }

  cancelFreshGoogleLogin(attempt: FreshGoogleLoginAttempt): void {
    if (!this.activeLogins.delete(attempt) || this.activeLogins.size > 0) return;
    this.suppressFollow = this.baseSuppressFollow || performance.now() < this.disabledUntil;
    this.baseSuppressFollow = false;
    clearTimeout(this.followTimer);
    this.followTimer = undefined;
    this.endFreshGoogleLogin();
    this.restoreApiKeyFallback();
  }

  private restoreApiKeyFallback(): void {
    // A confirmed marker deletion is a logged-out state, including when a
    // browser login was cancelled. Never synthesize a credential fallback.
    const ctx = this.activeContext;
    if (!ctx || this.apiKeyFallback || (this.ompOAuthState(ctx) ?? this.watchedLogin) === "absent") return;
    this.apiKeyFallback = true;
    this.deps.onSyncProvider();
  }

  async beginFreshGoogleLogin(accountId?: string, tried?: ReadonlySet<string>): Promise<FreshGoogleLoginAttempt> {
    if (accountId && tried?.has(accountId)) {
      throw new Error("Antigravity account " + accountId + " was already tried in this login");
    }
    await this.awaitFollowedLogout();
    if (this.deps.isPoolBusy()) {
      throw new Error("Wait for active Antigravity requests to finish before logging in.");
    }
    this.acquireLoginLock();
    // OMP removes the stale marker while the browser sign-in is still running.
    // That generation change must not be mistaken for a user logout and close
    // the new ACP runtime before the login can finish, so suppress it before
    // the teardown below can yield.
    const attempt: FreshGoogleLoginAttempt = { [freshGoogleLoginBrand]: true, ...(accountId === undefined ? {} : { accountId }) };
    if (this.activeLogins.size === 0) {
      this.baseSuppressFollow = this.suppressFollow;
    }
    this.activeLogins.add(attempt);
    this.suppressFollow = true;
try {
      clearTimeout(this.followTimer);
      this.followTimer = undefined;
      clearTimeout(this.followRetry);
      this.followRetry = undefined;
      await this.deps.closeAllRuntimes();
      // A different Google login must not restore the previous account's
      // mappings. OMP retains its transcript for a fresh backend reconstruction.
      await this.deps.logoutAllRuntimes();
      // The previous account's catalog and cache must not leak into the new
      // login, even if the browser sign-in is later cancelled or refused.
      this.deps.onCatalogInvalidate?.();
      // The old local credentials must be gone before a new sign-in can start.
      // removeCredentialsDurably first proves every owned process has exited,
      // so a surviving server cannot flush its token back after the delete.
      // Platform keychain/keyring entries belong to the legacy global login
      // and are never touched by an isolated profile login.
      await this.removeCredentialsDurably({
        beforeRemove: () => this.deps.clearCredentials({ kind: "login", accountId }),
        removePlatformStores: false,
      });
      return attempt;
    } catch (error) {
      // A refused or aborted login cleans up its own identity. The caller has
      // no identity to cancel until this method fulfills.
      if (this.activeLogins.delete(attempt) && this.activeLogins.size === 0) {
        this.suppressFollow = this.baseSuppressFollow || performance.now() < this.disabledUntil;
        this.baseSuppressFollow = false;
        this.endFreshGoogleLogin();
      }
      throw error;
    }
  }

  async performCommandLogout(ctx: OmpCommandContext, options: { global?: boolean } = {}): Promise<CommandLogoutResult> {
    await this.awaitFollowedLogout();
    if (this.deps.isPoolBusy()) {
      throw new Error("Wait for active Antigravity requests to finish before logging out.");
    }
    clearTimeout(this.followTimer);
    this.followTimer = undefined;
    clearTimeout(this.followRetry);
    this.followRetry = undefined;
    await this.deps.logoutAllRuntimes();
    await this.deps.closeAllRuntimes();
    const global = options.global === true;
    // Local logout clears only adapter-owned profiles and sessions. Platform
    // keychain/keyring entries belong to the legacy global login and are
    // removed only by an explicit `logout --global`.
    const { keychainRemoved, keyringRemoved } = await this.removeCredentialsDurably({
      beforeRemove: () => this.deps.clearCredentials({ kind: "logout", global }),
      removePlatformStores: global,
    });
    if (global) this.requirePlatformCredentialsRemoved({ keychainRemoved, keyringRemoved });
    this.deps.onCatalogInvalidate?.();
    // Removing the marker ourselves must not trigger the follow-up logout.
    this.selfLogout = true;
    let ompMarker: "removed" | "absent" | "unavailable";
    try {
      ompMarker = await removeOmpCredentialRecord(ctx);
      if (ompMarker !== "unavailable") {
        // A generation event firing after the selfLogout window would compare
        // against a stale login and schedule a redundant follow-up.
        this.watchedLogin = this.ompOAuthState(ctx);
        clearTimeout(this.followTimer);
        this.followTimer = undefined;
      }
    } finally { this.selfLogout = false; }
    if (ompMarker !== "unavailable") {
      // Drop the config apiKey with the marker even without the watcher.
      this.apiKeyFallback = false;
      this.deps.onSyncProvider();
    }
    return { keychainRemoved, keyringRemoved, ompMarker };
  }

  private async finishFollowedLogout(shouldContinue: () => boolean): Promise<void> {
    if (this.deps.isPoolBusy()) {
      // Never interrupt an in-flight Antigravity request; retry once idle.
      clearTimeout(this.followRetry);
      this.followRetry = setTimeout(() => {
        this.followRetry = undefined;
        if (shouldContinue()) this.runFollowedLogout(shouldContinue);
      }, logoutFollow.retryMs);
      this.followRetry.unref?.();
      return;
    }
    // Close the runtimes first so a dying ACP server cannot flush its token back
    // after the file credentials are removed. Then re-check OMP's marker before
    // touching credentials: a quick re-login may have restored it while the
    // asynchronous teardown was in flight.
    await this.deps.closeAllRuntimes();
    if (!shouldContinue()) return;
    await this.deps.clearSessions();
    // The session clear is also asynchronous; re-check before clearing the local
    // credentials. Only the synchronous file-credential clear happens after
    // this final guard.
    if (!shouldContinue()) return;
    // The OMP /logout follow-up is local: platform keychain/keyring entries
    // belong to the legacy global login and stay until an explicit
    // `logout --global`.
    await this.removeCredentialsDurably({
      shouldContinue,
      beforeRemove: () => this.deps.clearCredentials({ kind: "logout", global: false }),
      removePlatformStores: false,
    });
    if (!shouldContinue()) return;
    this.deps.onCatalogInvalidate?.();
    // Keep the confirmation terse; /antigravity-acp account shows the details.
    try {
      this.activeContext?.ui?.notify?.(
        formatLogoutSummary({ keychainRemoved: undefined, keyringRemoved: undefined, followed: true }), "info");
    } catch { /* the host UI may already be gone */ }
  }

  // The follow-up runs detached from timer callbacks; a failure must not
  // become an unhandled rejection, and the notice stays credential-free.
  private runFollowedLogout(shouldContinue: () => boolean): void {
    const tracked = this.finishFollowedLogout(shouldContinue).catch(() => {
      try {
        this.activeContext?.ui?.notify?.("Antigravity ACP: the logout OMP started could not be finished. Run /antigravity-acp logout to retry.", "error");
      } catch { /* the host UI may already be gone */ }
    });
    this.followedLogout = tracked;
    void tracked.then(() => {
      if (this.followedLogout === tracked) this.followedLogout = undefined;
    });
  }

  handleCredentialDisabled(event: unknown): void {
    // Automatic soft-disables (for example an invalid_grant refresh) must not
    // destroy the Antigravity-side login. OMP emits credential_disabled for
    // those, but not for user-initiated removals such as /logout.
    if (event && typeof event === "object" && "provider" in event && event.provider === "antigravity-acp-provider") {
      this.disabledUntil = performance.now() + logoutFollow.disabledSuppressionMs;
      this.suppressFollow = true;
    }
  }

  watchOmpCredentials(ctx: OmpCommandContext | undefined, hostKey?: object): void {
    const credentials = ompCredentialStore(ctx);
    if (!ctx || !credentials?.getOAuth || !credentials.onGeneration) return;
    const key = hostKey ?? DEFAULT_HOST_KEY;
    const previous = ompCredentialStore(this.hostContexts.get(key));
    this.hostContexts.delete(key);
    this.hostContexts.set(key, ctx);
    if (previous && previous !== credentials) this.stopWatchingIfUnused(previous);

    if (this.deps.pi && !this.watchingCredentialDisabled) {
      this.watchingCredentialDisabled = true;
      this.deps.pi.on("credential_disabled", event => this.handleCredentialDisabled(event));
    }

    // Hosts can share a credential store. Subscribe once per live store, but
    // always read from the latest live context, not the one that subscribed.
    if (!this.credentialWatchers.has(credentials)) {
      if (this.credentialWatchers.size === 0) this.watchedLogin = this.ompOAuthState(ctx);
      this.credentialWatchers.set(credentials, credentials.onGeneration(() => this.onCredentialGeneration()));
    }
  }

  private onCredentialGeneration(): void {
    const state = this.ompOAuthState(this.activeContext);
    if (state === undefined) return;
    const previous = this.watchedLogin;
    const wasPresent = typeof previous === "object";
    const current = typeof state === "object";
    this.watchedLogin = state;
    // OMP lists stored credentials before lent accounts. Re-registering a
    // provider withdraws and re-lists its loans, so reacting to those rows
    // would register it again. A remaining account also rules out a full logout.
    if (state === "other") return;
    if (current) {
      this.suppressFollow = false;
      this.baseSuppressFollow = false;
      this.disabledUntil = 0;
    } else if (this.activeLogins.size > 0) {
      this.suppressFollow = true;
    } else if (performance.now() >= this.disabledUntil) {
      this.suppressFollow = false;
    }
    if (wasPresent !== current) {
      // Flip the config apiKey in the same synchronous tick as the marker
      // change: OMP's own logout report then finds no remaining
      // "provider config (fallback)" source, while a fresh profile that
      // never stored a marker keeps the catalog visible.
      this.apiKeyFallback = current;
      this.deps.onSyncProvider();
    }
    if (!wasPresent || current || this.selfLogout) return;
    const shouldContinue = () => this.canFollowLogout(previous.accountId);
    clearTimeout(this.followTimer);
    this.followTimer = setTimeout(() => {
      this.followTimer = undefined;
      if (process.env.OMP_ACP_FOLLOW_LOGOUT === "0") return;
      if (this.suppressFollow && (this.activeLogins.size > 0 || performance.now() < this.disabledUntil)) {
        this.suppressFollow = false;
        this.disabledUntil = 0;
        this.restoreApiKeyFallback();
        return;
      }
      // A quick re-login after the removal cancels the cleanup.
      if (!shouldContinue()) {
        this.restoreApiKeyFallback();
        return;
      }
      this.runFollowedLogout(shouldContinue);
    }, logoutFollow.delayMs);
    this.followTimer.unref?.();
  }
}
