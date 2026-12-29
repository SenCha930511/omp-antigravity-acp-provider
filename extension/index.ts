// OMP 18.x adapter for the Antigravity ACP runtime (Pi 1.1 API). The runtime
// itself is owned source under ./runtime; the adapter only translates the
// provider registration contract and OMP-specific behaviour.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { resolveAdapterStateDir } from "./state-path.ts";
import { applyApiCostEstimate } from "./pricing.ts";
import { fetchCliQuota } from "./usage-accounting.ts";
import { createQuotaUsageProvider, type QuotaSnapshotWithIdentity } from "./quota-usage.ts";
import { ensureLoopbackBypass } from "./proxy-env.ts";
import {
  compareVersions,
  type DirectCommand,
  inspectRuntimeLaunchPlan,
  isCliLaunchSource,
  quotaSourceForPlan,
  resolveAcpPermissionProfile,
  resolveLaunchTarget,
  resolveRuntimeLaunchPlan,
  type RuntimeLaunchPlan,
} from "./runtime/launch.ts";
import {
  loadAdapterConfig,
  loadRuntimeSourcePreference,
  parseSharedDaemonIdleMs,
  resolveAdapterPermissionMode,
  resolveSharedDaemonEnabled,
  type AdapterPermissionMode,
  type EffectivePermissionMode,
} from "./adapter-config.ts";
import { SessionRuntimePool } from "./runtime-pool.ts";
import { AccountStore } from "./account-store.ts";
import { createAccountCredentialSource } from "./account-credential-source.ts";
import { ownerRoutingId, resolveSessionRoute } from "./runtime/routing.ts";
import { waitForPreparation } from "./turn-cancellation.ts";
import { createStructuredFingerprintMemo } from "./runtime/binding.ts";
import { Diagnostics, instrumentRuntime } from "./diagnostics.ts";
import { stableTools } from "./tool-order.ts";
import type { Context, Message, Tool } from "@earendil-works/pi-ai";
import { toolDeclarations, normalizeOmpSystemDeltas } from "./omp-context.ts";
import { restoreOmpToolDescriptions } from "./tool-catalog.ts";
import { withBridgeAgent, withCliGeminiDir } from "./runtime/bridge-agent.ts";
import { OmpSessionLifecycle, type OmpProviderSessionState } from "./omp-session-lifecycle.ts";
import { DEFAULT_USAGE_MODE, loadContextSettings, type ContextSettings } from "./context-settings.ts";
import { PARTNER_FALLBACK_MODELS, projectCatalog, selectRuntimeModel, type PublicCatalogModel } from "./model-catalog.ts";
import { TranscriptRouting, type RoutingAttempt } from "./transcript-routing.ts";
import { attachHostBinding, sessionArtifactsDir, streamNavigationSource, type AdapterEngine, type HostBinding, type OmpHostApi } from "./host-binding.ts";
import { generateAcpImage, IMAGE_MODEL, type ImageOptions, type ImageRequest } from "./image-role.ts";
import { loadToolPolicy } from "./tool-policy.ts";
import type { NativeToolMode } from "./tool-routing.ts";
import {
  MARKER,
  OmpAuthCoordinator,
  antigravityAccountEmail,
  authReady,
  keychain,
  legacyGlobalLoginDetected,
  logoutFollow,
  type OmpCommandContext,
} from "./auth-sync.ts";
import { quotaProbeEnv, withAccountEnv } from "./account-env.ts";
import { CatalogStore, type ConfiguredCatalogModel } from "./catalog-store.ts";
import { ensureProviderModelsEnabledInDir } from "./omp-model-whitelist.ts";
import type { CommandControllerDeps, ToolAuditSummary } from "./commands.ts";
import { formatCompactionNotice } from "./acp-compaction.ts";
import { classifyAcpFailure } from "./acp-errors.ts";
import { runWebSearch, WEB_SEARCH_MODEL, type WebSearchParams } from "./web-search.ts";
import { createWarmRolePool } from "./warm-role-pool.ts";
import {
  AcpSessionStore,
  AntigravityRuntime,
  FALLBACK_MODELS,
  MANAGED_AUTH_MARKER,
  PERMISSION_RESULT_KIND,
  PERMISSION_TOOL_NAME,
  PiEventWriter,
  SessionCleanup,
  TierConnection,
  Type,
  accountAuthMarker,
  checkAntigravityAcpUpdate,
  checkManagedAgyCliUpdate,
  clearAntigravityAccountCredentials,
  clearAntigravityLegacyGlobalCredentials,
  clearAntigravityLogoutMarker,
  createAntigravityProvider,
  gcloudConfigDir,
  isAntigravityLoggedOut,
  isInvalidAccountAuthMarker,
  inspectAntigravityCliQuotaAuth,
  inspectRuntimeSetup,
  inspectSharedDaemons,
  loadConfig,
  migrateLegacyConfig,
  parseAccountAuthMarker,
  planToolProjection,
  prepareManagedRuntime,
  registerSessionStoreMutationObserver,
  resolveAntigravityAcpDirectory,
  resolveAntigravityCliTokenSource,
  sharedDaemonCredentialFingerprint,
  stopSharedDaemons,
  syncAntigravityAccountCliToken,
  updateAntigravityAcpRuntime,
  updateManagedAgyCli,
  usableApiKey,
  type OmpStreamOptions,
} from "./runtime.mjs";

export { keychain, logoutFollow, resolveAdapterStateDir };

// Offline catalog used before the first ACP discovery. Keep the newest
// families here so a fresh install or an auth gap still exposes them; the
// CatalogStore marks these entries as unverified until a real refresh lands.
export function offlineFallbackModels(): PublicCatalogModel[] {
  return [
    ...FALLBACK_MODELS,
    ...projectCatalog([
      { modelId: "gemini-4-argon-low", name: "Gemini 4 Argon (low)" },
      { modelId: "gemini-4-argon-medium", name: "Gemini 4 Argon (medium)" },
      { modelId: "gemini-4-argon-high", name: "Gemini 4 Argon (high)" },
      { modelId: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (low)" },
      { modelId: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (medium)" },
      { modelId: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (high)" },
      { modelId: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (xhigh)" },
      { modelId: "gemini-helium-low", name: "Gemini Helium (low)" },
      { modelId: "gemini-helium-medium", name: "Gemini Helium (medium)" },
      { modelId: "gemini-helium-high", name: "Gemini Helium (high)" },
      { modelId: "gemini-helium-xhigh", name: "Gemini Helium (xhigh)" },
    ]),
    ...PARTNER_FALLBACK_MODELS,
  ];
}

const defaultConnectionFactory = (options: ConstructorParameters<typeof TierConnection>[0]): TierConnection =>
  new TierConnection(options);

// Match gcpAdcAvailable's file selection without reading the credential. An
// in-place rotation or atomic replacement must also retire the old identity.
function adcFileIdentity(env: NodeJS.ProcessEnv, home: string) {
  const explicit = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
  const config = gcloudConfigDir(env, home);
  const file = explicit || path.join(config, "application_default_credentials.json");
  const resolved = path.resolve(file === "~" || file.startsWith("~/") || file.startsWith("~\\")
    ? path.join(home, file.slice(2)) : file);
  try {
    const stat = fs.statSync(resolved);
    return [resolved, stat.dev, stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size];
  } catch { return [resolved]; }
}

// Role processes inherit local OAuth, API key and Google ADC configuration.
// Only the digest is retained by the pool or quota cache.
function roleCredentialKey(apiKey?: string, geminiHome?: string): string {
  const env = process.env;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  const inherited = usableApiKey(env.GEMINI_API_KEY);
  return createHash("sha256").update(JSON.stringify([
    sharedDaemonCredentialFingerprint(apiKey),
    inherited ? sharedDaemonCredentialFingerprint(inherited) : "oauth",
    geminiHome ?? env.GEMINI_HOME, home, env.AGY_ACP_FORCE_FILE_STORAGE,
    env.GOOGLE_CLOUD_PROJECT, env.GOOGLE_CLOUD_PROJECT_ID, env.GCLOUD_PROJECT, env.CLOUDSDK_CORE_PROJECT,
    env.GOOGLE_APPLICATION_CREDENTIALS, env.CLOUDSDK_CONFIG, env.APPDATA, env.XDG_CONFIG_HOME,
    adcFileIdentity(env, home),
  ])).digest("hex");
}

export interface OmpAdapterOptions {
  // An injected factory keeps fixtures offline, so warmup stays opt-in for it:
  // a test exercises the real standby lifecycle without a network spawn.
  warmup?: boolean;
  // Direct registrations stay isolated unless sharing is explicitly requested.
  shared?: boolean;
}

// Standby warmup is a latency optimization, never a requirement. `off`, or any
// value this adapter does not recognize, leaves every request on the cold path.
function warmupSetting(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OMP_ACP_WARMUP?.trim().toLowerCase();
  if (raw === undefined || raw === "") return true;
  if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return false;
  return raw === "on" || raw === "1" || raw === "true" || raw === "yes" || raw === "auto";
}

// An empty environment variable is a common shell artifact, not an explicit
// zero. Treat it as unset so it cannot silently disable idle/cap/standby
// behavior that the documented defaults enable.
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  return raw === undefined || raw.trim() === "" ? fallback : Number(raw);
}

// The identity a standby must share with a real request before it is reused.
interface WarmupSignature {
  cwd: string;
  target: string;
  autoApprove: boolean;
  nativeTools: NativeToolMode;
  debugToolUpdates: boolean;
  usageMode: "auto" | "off";
  credential: string;
  account: string;
}

// Discovery and install can outlive a shutdown request; the standby task stops
// at its next generation check, so teardown only waits this long.
const WARMUP_STOP_TIMEOUT_MS = 1_000;
// A managed cold discovery unpacks the whole PyInstaller runtime. The cache
// already names every selectable model, so a fresh one skips the startup spawn.
const STARTUP_REFRESH_MAX_CACHE_AGE_MS = 24 * 60 * 60_000;
// OMP abandons a background usage request after 10 s, but a managed quota
// probe needs its full startup. Serve its result for this long instead of
// cold-spawning the runtime on every 5-minute usage tick.
const MANAGED_QUOTA_CACHE_TTL_MS = 15 * 60_000;
const MANAGED_QUOTA_RETRY_MS = 15 * 60_000;

// Auto-approval is a permission-mode decision, not a fallback: a headless host
// cannot prompt, so only a mode that already trusts the agent may answer here.
// `default` must deny rather than silently grant what an interactive user would
// have been asked about.
export async function resolvePermissionDecision(
  request: { id: string; title: string; options: Array<{ id?: string; label?: string; kind?: string }> },
  ctx: { hasUI?: boolean; ui?: { select?: (title: string, options: string[]) => Promise<string | undefined> } },
  permissionMode: EffectivePermissionMode,
): Promise<{ optionId: string | undefined; text: string; cancelled: boolean }> {
  const labels = request.options.map(option => option.label ?? option.id ?? "");
  let selected: string | undefined;
  if (ctx?.hasUI !== false && ctx?.ui?.select) {
    try {
      selected = await ctx.ui.select(request.title, labels);
    } catch {
      selected = undefined;
    }
  }
  let optionId = selected !== undefined ? request.options[labels.indexOf(selected)]?.id : undefined;
  let text = optionId ? `Permission: ${selected}` : "Permission denied.";
  if (!optionId && (ctx?.hasUI === false || !ctx?.ui?.select)
    && (permissionMode === "auto_edit" || permissionMode === "yolo")) {
    const allowOption = autoApprovableOption(request.options);
    if (allowOption?.id) {
      optionId = allowOption.id;
      text = `Permission: ${allowOption.label ?? allowOption.id}`;
    }
  }
  return { optionId, text, cancelled: !optionId };
}

// A one-shot grant keeps the user's later choices open; `allow_always` is only
// used when the server offers nothing narrower.
function autoApprovableOption(
  options: Array<{ id?: string; label?: string; kind?: string }>,
): { id?: string; label?: string; kind?: string } | undefined {
  const rankOf = (option: { id?: string; kind?: string }): number | undefined => {
    const kind = option.kind ?? "";
    const id = option.id ?? "";
    if (kind === "allow_once" || id === "allow_once") return 0;
    if (kind === "allow_always" || id === "allow_always") return 1;
    if (kind === "allow" || id === "allow") return 2;
    if (kind.startsWith("allow") || id.startsWith("allow")) return 3;
    return undefined;
  };
  let best: { id?: string; label?: string; kind?: string } | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const option of options) {
    if (!option.id) continue;
    const rank = rankOf(option);
    if (rank === undefined || rank >= bestRank) continue;
    best = option;
    bestRank = rank;
  }
  return best;
}

// The CLI token sync is an isolated-tree convenience, never the login itself:
// it is skipped after a logout, resolves both sides from the same environment
// rules as the ACP tree, and replaces the target atomically so concurrent
// preparations can never leave a truncated token behind.
export function syncAntigravityOAuthToken(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    const acpDir = resolveAntigravityAcpDirectory(env);
    if (isAntigravityLoggedOut(acpDir)) return false;
    const cliToken = resolveAntigravityCliTokenSource(env);
    const acpToken = path.join(acpDir, "antigravity-oauth-token");
    const cliStat = fs.statSync(cliToken);
    if (!cliStat.isFile()) return false;
    try {
      if (fs.statSync(acpToken).mtimeMs >= cliStat.mtimeMs) return false;
    } catch { /* A missing target is always replaced. */ }
    fs.mkdirSync(acpDir, { recursive: true, mode: 0o700 });
    const temporary = `${acpToken}.${randomUUID()}.tmp`;
    try {
      fs.copyFileSync(cliToken, temporary);
      try { fs.chmodSync(temporary, 0o600); } catch { /* Windows has no POSIX mode. */ }
      fs.renameSync(temporary, acpToken);
      // Logout writes its marker before deleting credentials. If it landed
      // during this copy, the marker wins and the copied token must not revive
      // the login.
      if (isAntigravityLoggedOut(acpDir)) {
        fs.rmSync(acpToken, { force: true });
        return false;
      }
    } finally {
      fs.rmSync(temporary, { force: true });
    }
    return true;
  } catch {
    // Best effort: never fail runtime preparation if token sync encounters filesystem errors.
    return false;
  }
}

export default async function (pi: OmpHostApi) {
  return registerOmpAdapter(pi, resolveAdapterStateDir(), defaultConnectionFactory, { shared: true });
}

// Module-local by design: a real extension reload creates a new generation.
const sharedEngines = new Map<string, AdapterEngine>();

// Explicit state injection keeps command integration tests away from user data.
export async function registerOmpAdapter(pi: OmpHostApi, stateDir: string,
  createConnection: (options: ConstructorParameters<typeof TierConnection>[0]) => TierConnection = defaultConnectionFactory,
  options: OmpAdapterOptions = {}) {
  const key = path.resolve(stateDir);
  let engine = options.shared ? sharedEngines.get(key) : undefined;
  if (!engine) {
    engine = createAdapterEngine(key, createConnection, options);
    if (options.shared) sharedEngines.set(key, engine);
  }
  try { attachHostBinding(engine, pi); }
  catch (error) {
    if (!engine.activeHosts.size) await engine.evict();
    throw error;
  }
}

function createAdapterEngine(stateDir: string, createConnection: typeof defaultConnectionFactory, options: OmpAdapterOptions): AdapterEngine {
  const activeHosts = new Set<HostBinding>();
  const configPath = path.join(stateDir, "config.json");
  const cachePath = path.join(stateDir, "models-cache.json");
  const toolPolicyPath = path.join(stateDir, "omp-tools.json");
  const contextPath = path.join(stateDir, "context.json");
  // Preserve restrictive legacy permissions before merged defaults are derived.
  migrateLegacyConfig(configPath);
  loadConfig(configPath);
  let legacyContextSettings: ContextSettings;
  try {
    legacyContextSettings = loadContextSettings(contextPath);
  } catch (error) {
    console.warn("[antigravity-acp] Ignoring invalid context settings; using model defaults.", error instanceof Error ? error.message : String(error));
    legacyContextSettings = { defaults: {}, models: {} };
  }
  const legacyToolPolicy = loadToolPolicy(toolPolicyPath);
  const diagnosticsPath = path.join(stateDir, "diagnostics.json");
  const legacyDiagnostics = new Diagnostics(diagnosticsPath);
  let adapterConfig = loadAdapterConfig(configPath, {
    nativeTools: legacyToolPolicy.nativeTools,
    debugToolUpdates: legacyToolPolicy.debugToolUpdates,
    usageMode: legacyContextSettings.defaults.usageMode,
    diagnostics: legacyDiagnostics.status().enabled,
  });
  let contextSettings: ContextSettings = {
    ...legacyContextSettings,
    defaults: { ...legacyContextSettings.defaults, usageMode: adapterConfig.usageMode },
  };
  let toolPolicy = { nativeTools: adapterConfig.nativeTools, debugToolUpdates: adapterConfig.debugToolUpdates };
  let permissionPreference: AdapterPermissionMode = adapterConfig.permissions;
  let permissionMode: EffectivePermissionMode = resolveAdapterPermissionMode(
    permissionPreference, path.dirname(stateDir), process.cwd());
  const sessionStorePath = path.join(stateDir, "sessions.json");
  const sessionStore = new AcpSessionStore(sessionStorePath);
  const cleanup = new SessionCleanup(stateDir);
  const diagnostics = adapterConfig.diagnostics === legacyDiagnostics.status().enabled
    ? legacyDiagnostics
    : new Diagnostics(diagnosticsPath, adapterConfig.diagnostics);
  // Count saved records from disk so /antigravity-acp account needs no runtime.
  let savedSessionCache: { stamp: string; count: number } | undefined;
  const savedSessionCount = (): number => {
    let stamp: string | undefined;
    try {
      const stat = fs.statSync(sessionStorePath);
      stamp = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
    } catch { /* Missing or unreadable store: fall through to a fresh read. */ }
    if (stamp !== undefined && savedSessionCache?.stamp === stamp) return savedSessionCache.count;
    let count = 0;
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(sessionStorePath, "utf8"));
      if (Array.isArray(parsed)) for (const record of parsed) {
        if (record && typeof record === "object" && "piSessionId" in record && typeof record.piSessionId === "string") count++;
      }
    } catch { return 0; }
    if (stamp !== undefined) savedSessionCache = { stamp, count };
    return count;
  };

  // Loading this global extension must not start ACP or query Google.
  let readiness: Promise<void> | undefined;
  let launchPlan: Promise<RuntimeLaunchPlan | undefined> | undefined;
  let selectedLaunchPlan: RuntimeLaunchPlan | undefined;
  const currentPermissionProfile = () => resolveAcpPermissionProfile(selectedLaunchPlan, permissionMode);

  const accountStore = new AccountStore(stateDir);
  const accountCredentialSource = createAccountCredentialSource(accountStore);
  const migratePrimaryLogin = () => {
    try { return accountStore.migrateLegacyPrimaryLogin(); } catch { return "none" as const; }
  };
  migratePrimaryLogin();
  let currentAccountId: string | undefined;
  const selectedAccountId = (): string => {
    if (currentAccountId === "primary") return "primary";
    try {
      return currentAccountId ?? accountStore.selectAccount() ?? "primary";
    } catch {
      return "primary";
    }
  };
  const accountHomeForId = (accountId: string): string =>
    accountId === "primary" ? accountStore.primaryProfileHome() : accountStore.homeOf(accountId);
  const currentAccountGeminiHome = (): string => {
    try {
      return accountHomeForId(selectedAccountId());
    } catch {
      return accountStore.primaryProfileHome();
    }
  };
  const accountIdForCredential = (apiKey: string | undefined): string => {
    if (isInvalidAccountAuthMarker(apiKey)) throw new Error("Antigravity account marker is invalid");
    const marked = parseAccountAuthMarker(apiKey);
    if (marked) {
      if (marked !== "primary" && !accountStore.get(marked)) {
        throw new Error(`Antigravity account is not registered: ${marked}`);
      }
      return marked;
    }
    return selectedAccountId();
  };
  const credentialScope = (apiKey: string | undefined): string => {
    if (isInvalidAccountAuthMarker(apiKey)) throw new Error("Antigravity account marker is invalid");
    const marked = parseAccountAuthMarker(apiKey);
    if (marked) {
      if (marked !== "primary" && !accountStore.get(marked)) {
        throw new Error(`Antigravity account is not registered: ${marked}`);
      }
      return `account:${marked}`;
    }
    const realKey = usableApiKey(apiKey);
    return realKey ? sharedDaemonCredentialFingerprint(realKey) : `account:${selectedAccountId()}`;
  };
  const profileEnvFor = (home: string): NodeJS.ProcessEnv =>
    home === accountStore.primaryProfileHome() ? accountStore.primaryProfileEnv() : withAccountEnv(process.env, home);

  function prepareRuntime() {
    migratePrimaryLogin();
    let synced = false;
    try {
      if (syncAntigravityAccountCliToken(currentAccountGeminiHome(), { respectLogoutMarker: true })) synced = true;
    } catch { /* Profile token sync is best effort. */ }
    if (synced) {
      invalidateWarmup();
      invalidateQuota();
    }
    launchPlan ??= resolveRuntimeLaunchPlan(stateDir).then(plan => {
      selectedLaunchPlan = plan;
      return plan;
    });
    readiness ??= launchPlan.then(async plan => {
      if (!plan) throw new Error("ACP runtime launch plan is not ready.");
      selectedLaunchPlan = await prepareManagedRuntime(plan, { configPath });
    }).catch((error: unknown) => {
      readiness = undefined;
      launchPlan = undefined;
      selectedLaunchPlan = undefined;
      throw error;
    });
    return readiness;
  }

  async function authRuntimeSource() {
    return (selectedLaunchPlan ?? await inspectRuntimeLaunchPlan(stateDir)).source;
  }

  // Inference and model discovery must not let the ACP server open an
  // interactive Google consent flow at session/new. A missing local login is a
  // user action, not a reason to leave the submitted message pending. An
  // OMP-stored API key is not guessed at here: the ACP server's advertised
  // api-key method validates the actual secret during session setup. The
  // managed marker is an OMP placeholder, never a substitute credential.
  async function requireAcpAuth(apiKey?: string): Promise<void> {
    if (usableApiKey(apiKey)) return;
    migratePrimaryLogin();
    if (await authReady(authRuntimeSource, {
      primaryHome: accountStore.primaryProfileHome(),
      env: accountStore.primaryProfileEnv(),
    })) return;
    if (accountStore.list().some(a => {
      const status = accountStore.healthOf(a.id).status;
      return status === "oauth-refreshable" || status === "gcp-adc";
    })) return;
    if (await legacyGlobalLoginDetected(accountStore)) {
      throw new Error("Antigravity ACP is not signed in to the isolated profile. A legacy global Antigravity login was found; run /login to move it into the adapter profile.");
    }
    throw new Error("Antigravity ACP is not signed in. Run /login (or /antigravity-acp login) before sending a message.");
  }
  const currentRoleCredentialKey = (apiKey?: string): string => roleCredentialKey(apiKey, currentAccountGeminiHome());
  // Independent requests live through teardown, not just until OMP gets a result.
  const roleTurns = new Map<AbortController, Promise<unknown>>();
  let managedUpdateActive = false;
  let activeStreams = 0;

  async function closeRoleTurns() {
    for (const controller of roleTurns.keys()) controller.abort();
    await Promise.allSettled(roleTurns.values());
    await Promise.allSettled([warmSearchPool.drain(), warmImagePool.drain()]);
  }

  const roleModels: { id: string; kind: string; api: string }[] = [];
  function withRoleModels(models: readonly ConfiguredCatalogModel[]) {
    // Role IDs belong to OMP, not the server's chat model selector. Give
    // each registration its own copy because hosts can mutate the rows.
    return [...models.filter(model => !roleModels.some(role => role.id === model.id)), ...structuredClone(roleModels)];
  }
  const connections = new Set<TierConnection>();
  const connectionHomes = new WeakMap<TierConnection, string>();
  const idleTimeoutMs = envNumber("OMP_ACP_IDLE_TIMEOUT_MS", 900_000);
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 0 || idleTimeoutMs > 2_147_483_647 || (idleTimeoutMs > 0 && idleTimeoutMs < 1000)) {
    throw new Error("OMP_ACP_IDLE_TIMEOUT_MS must be 0 (disabled) or an integer between 1000 and 2147483647");
  }
  const maxIdleEntries = envNumber("OMP_ACP_MAX_IDLE_RUNTIMES", 1);
  if (!Number.isSafeInteger(maxIdleEntries) || maxIdleEntries < 0) throw new Error("OMP_ACP_MAX_IDLE_RUNTIMES must be a nonnegative integer (0 disables the cap)");
  const sharedDaemonIdleMs = parseSharedDaemonIdleMs();
  const toolProjectionMemo = createStructuredFingerprintMemo();
  let toolRevision = 0;

  let lastToolAudit: ToolAuditSummary | undefined;
  let cachedToolProjection: {
    revision: string;
    tools: Tool[];
    audit: ToolAuditSummary;
  } | undefined;

  // A spawn is described once so warmup and a real request can compare the
  // exact target, cwd, permission process flag and tool policy before a
  // standby is reused.
  interface PreparedSpawn {
    options: ConstructorParameters<typeof TierConnection>[0];
    signature: WarmupSignature;
  }

  function prepareSpawn(
    options: ConstructorParameters<typeof TierConnection>[0],
    isolated = false,
    bundleAutoApprove?: boolean,
  ): PreparedSpawn {
    const autoApproveProcess = !isolated && (bundleAutoApprove ?? currentPermissionProfile().autoApproveProcess);
    const env = ensureLoopbackBypass({
      ...(options.env ?? process.env),
    });
    if (options.accountGeminiHome) {
      env.GEMINI_HOME = options.accountGeminiHome;
      env.AGY_ACP_FORCE_FILE_STORAGE = "1";
    }
    if (autoApproveProcess) env.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS = "1";
    else delete env.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS;
    const identity = {
      cwd: path.resolve(options.cwd ?? process.cwd()),
      autoApprove: autoApproveProcess,
      nativeTools: toolPolicy.nativeTools,
      debugToolUpdates: toolPolicy.debugToolUpdates,
      usageMode: contextSettings.defaults.usageMode ?? DEFAULT_USAGE_MODE,
      credential: options.sharedDaemonCredential ?? "managed",
      account: options.accountGeminiHome ?? "",
    } as const;
    const sharedDaemonAllowed = !options.accountGeminiHome || options.accountGeminiHome === accountStore.primaryProfileHome();
    const sharedDaemonEnabled = !isolated && resolveSharedDaemonEnabled(adapterConfig.sharedDaemon, env);
    const sharedDaemon = !sharedDaemonAllowed ? undefined : (options.sharedDaemon
      ?? (sharedDaemonEnabled && options.command === undefined && options.entryPath === undefined
        ? { stateDir, idleTimeoutMs: sharedDaemonIdleMs }
        : undefined));
    // `launch` record comes from an inspected plan (quota) and is already the
    // verified target; inference never supplies it and still resolves and
    // verifies the selected plan below.
    if (options.command !== undefined || options.entryPath !== undefined || options.launch !== undefined) {
      const target = options.launch !== undefined
        ? `launch:${options.launch.command}\u0000${(options.launch.args ?? []).join("\u0000")}`
        : options.command !== undefined
          ? `command:${options.command}\u0000${(options.args ?? []).join("\u0000")}`
          : `entry:${options.entryPath}`;
      return { options: { ...options, ...(sharedDaemon ? { sharedDaemon } : {}), env }, signature: { ...identity, target } };
    }
    // The plan owns the spawn target, so the runtime never has to resolve a
    // runtime from shared environment state.
    const plan = selectedLaunchPlan;
    if (!plan) throw new Error("ACP runtime launch plan is not ready; prepare the runtime before spawning ACP.");
    // agy 1.6+ resolves OAuth app-data relative to HOME, so an isolated OAuth
    // profile needs HOME pinned as well. GCP ADC and API keys keep the real
    // HOME so gcloud credentials still resolve.
    if (options.accountGeminiHome
      && isCliLaunchSource(plan.source)
      && plan.cliVersion !== undefined
      && compareVersions(plan.cliVersion, "1.6.0") >= 0
      && !options.sharedDaemonCredential?.startsWith("key:")
      && inspectAntigravityCliQuotaAuth(options.accountGeminiHome, env) === "cli-oauth") {
      env.HOME = options.accountGeminiHome;
      env.USERPROFILE = options.accountGeminiHome;
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
    }
    // The verified plan target is spawned through the owned supervisor, so the
    // process tree, Windows batch wrappers and node resolution stay owned.
    const target = resolveLaunchTarget(plan, { autoApproveProcess });
    const launch = withBridgeAgent(plan, withCliGeminiDir(plan, target, env), options.ompNativeTools, env);
    return {
      options: { ...options, launch, ...(sharedDaemon ? { sharedDaemon } : {}), env },
      signature: { ...identity, target: `launch:${launch.command}\u0000${launch.args.join("\u0000")}` },
    };
  }

  // Discovery, quota and fixture callers spawn directly; only the inference
  // path below may consume a warmed standby.
  function spawnConnection(options: ConstructorParameters<typeof TierConnection>[0], isolated = false): TierConnection {
    const prepared = prepareSpawn(options, isolated);
    const connection = createConnection(prepared.options);
    if (prepared.options.accountGeminiHome) connectionHomes.set(connection, prepared.options.accountGeminiHome);
    if (connection.process?.exited) {
      connections.add(connection);
      void connection.process.exited.finally(() => {
        connections.delete(connection);
      });
    }
    return connection;
  }

  // Standby warmup keeps one initialized, session-less ACP connection for the
  // next real binding. It is published only after initialize resolves, is
  // never given a throwaway session, and is closed whenever its target or
  // policy identity changes.
  // An injected factory keeps fixtures offline, so warmup needs the explicit
  // adapter opt-in there; production uses the default factory and the env flag.
  const warmupEnabled = warmupSetting()
    && (createConnection === defaultConnectionFactory || options.warmup === true);
  interface WarmupStandby {
    connection: TierConnection;
    signature: WarmupSignature;
    idleTimer?: NodeJS.Timeout;
  }
  const standbyTtlMs = envNumber("OMP_ACP_STANDBY_TTL_MS", 300_000);
  if (!Number.isSafeInteger(standbyTtlMs) || standbyTtlMs < 0 || standbyTtlMs > 2_147_483_647) {
    throw new Error("OMP_ACP_STANDBY_TTL_MS must be 0 or an integer between 1 and 2147483647");
  }
  const rolePoolOptions = {
    maxSlots: 2, ttlMs: standbyTtlMs, enabled: () => warmupEnabled, disposed: () => engine.disposed,
  };
  const warmSearchPool = createWarmRolePool(rolePoolOptions);
  const warmImagePool = createWarmRolePool(rolePoolOptions);
  let warmupStandby: WarmupStandby | undefined;
  let warmupTask: Promise<void> | undefined;
  let warmupTaskKey: string | undefined;
  let warmupStarting: TierConnection | undefined;
  let warmupAbort: AbortController | undefined;
  let warmupGeneration = 0;
  // A refresh that settles after shutdown must not restart warmup.
  let warmupEpoch = 0;
  const warmupClosings = new Set<Promise<void>>();

  function closeWarmupConnection(connection: TierConnection): Promise<void> {
    const closing = Promise.resolve().then(() => connection.close()).catch(() => undefined);
    warmupClosings.add(closing);
    void closing.then(() => { warmupClosings.delete(closing); });
    return closing;
  }

  const warmupKeyOf = (signature: Omit<WarmupSignature, "target" | "credential">): string =>
    [signature.cwd, signature.autoApprove ? "1" : "0", signature.nativeTools,
      signature.debugToolUpdates ? "1" : "0", signature.usageMode, signature.account].join("\u0000");

  function currentWarmupKey(): string {
    const profile = currentPermissionProfile();
    return warmupKeyOf({
      cwd: path.resolve(process.cwd()),
      autoApprove: profile.autoApproveProcess,
      nativeTools: toolPolicy.nativeTools,
      debugToolUpdates: toolPolicy.debugToolUpdates,
      usageMode: contextSettings.defaults.usageMode ?? DEFAULT_USAGE_MODE,
      account: currentAccountGeminiHome() ?? "",
    });
  }

  function sameWarmupSignature(left: WarmupSignature, right: WarmupSignature): boolean {
    return left.cwd === right.cwd && left.target === right.target && left.autoApprove === right.autoApprove
      && left.nativeTools === right.nativeTools && left.debugToolUpdates === right.debugToolUpdates
      && left.usageMode === right.usageMode && left.credential === right.credential && left.account === right.account;
  }

  // Drop any ready or in-flight standby. The in-flight task sees the generation
  // bump and closes its own connection instead of publishing it.
  function invalidateWarmup(): void {
    warmupGeneration += 1;
    warmupAbort?.abort();
    warmupAbort = undefined;
    warmupTaskKey = undefined;
    const starting = warmupStarting;
    warmupStarting = undefined;
    if (starting) void closeWarmupConnection(starting);
    const ready = warmupStandby;
    warmupStandby = undefined;
    if (ready?.idleTimer) clearTimeout(ready.idleTimer);
    if (ready) void closeWarmupConnection(ready.connection);
    warmSearchPool.invalidate();
    warmImagePool.invalidate();
  }

  async function runWarmup(generation: number, controller: AbortController): Promise<void> {
    const stale = () => controller.signal.aborted || generation !== warmupGeneration;
    try {
      const home = currentAccountGeminiHome();
      // A missing login is a user action; warmup must not surface it.
      if (!(await authReady(authRuntimeSource, {
        primaryHome: home,
        env: profileEnvFor(home),
      }))) return;
      if (stale()) return;
      // Serialized behind the same preparation every request uses, so warmup
      // never duplicates a discovery or install already in flight.
      await prepareRuntime();
      if (stale()) return;
      let prepared: PreparedSpawn;
      try {
        prepared = prepareSpawn({
          cwd: process.cwd(),
          ompNativeTools: toolPolicy.nativeTools,
          accountGeminiHome: home,
        });
      } catch {
        // No usable provider target: stay silent and let inference report it.
        return;
      }
      if (stale()) return;
      const connection = createConnection({
        ...prepared.options,
        ompNativeTools: toolPolicy.nativeTools,
        ompDebugToolUpdates: toolPolicy.debugToolUpdates,
        ompUsageMode: contextSettings.defaults.usageMode ?? DEFAULT_USAGE_MODE,
        ompCleanup: cleanup,
        ompDiagnostics: diagnostics,
      });
      if (prepared.options.accountGeminiHome) connectionHomes.set(connection, prepared.options.accountGeminiHome);
      warmupStarting = connection;
      try {
        await connection.initialize(controller.signal);
      } catch {
        if (warmupStarting !== connection) return; // A cancel already closed it.
        warmupStarting = undefined;
        await closeWarmupConnection(connection);
        return;
      }
      if (warmupStarting !== connection) return;
      warmupStarting = undefined;
      if (stale() || connection.process?.alive === false) {
        await closeWarmupConnection(connection);
        return;
      }
      const entry: WarmupStandby = { connection, signature: prepared.signature };
      warmupStandby = entry;
      if (standbyTtlMs > 0) {
        entry.idleTimer = setTimeout(() => {
          if (warmupStandby !== entry) return;
          warmupStandby = undefined;
          void closeWarmupConnection(entry.connection);
        }, standbyTtlMs);
        entry.idleTimer.unref?.();
      }
      void connection.process?.exited.finally(() => {
        if (entry.idleTimer) clearTimeout(entry.idleTimer);
        entry.idleTimer = undefined;
        if (warmupStandby === entry) warmupStandby = undefined;
      });
    } catch { /* Warmup is best effort; the cold path remains available. */ }
  }

  function startWarmup(): void {
    if (!warmupEnabled) return;
    // Resolution and invalidation happen synchronously before the idle sweep yields.
    void syncFollowedPermissions();
    if (connections.size > 0 || runtimes.values().length > 0) return;
    const key = currentWarmupKey();
    if (warmupStandby && warmupKeyOf(warmupStandby.signature) === key) return;
    if (warmupTask && warmupTaskKey === key) return;
    invalidateWarmup();
    const generation = ++warmupGeneration;
    const controller = new AbortController();
    warmupAbort = controller;
    warmupTaskKey = key;
    const task = runWarmup(generation, controller);
    warmupTask = task;
    void task.then(() => {
      if (warmupTask === task) { warmupTask = undefined; warmupTaskKey = undefined; }
      if (warmupAbort === controller) warmupAbort = undefined;
    });
  }

  // Only an inference request may consume a standby, and only when every
  // identity field matches. Handlers are rebound in place, never a new
  // transport, and a connection that cannot rebind is closed instead.
  function takeWarmup(
    signature: WarmupSignature,
    handlers: ConstructorParameters<typeof TierConnection>[0]["handlers"],
  ): TierConnection | undefined {
    const ready = warmupStandby;
    // Only a handler-bound binding may take a standby. Login and other
    // purpose-specific transports keep their own environment.
    if (!ready || handlers === undefined) return undefined;
    if (!sameWarmupSignature(ready.signature, signature) || ready.connection.process?.alive === false
      || typeof ready.connection.rebindHandlers !== "function") {
      if (ready.idleTimer) clearTimeout(ready.idleTimer);
      warmupStandby = undefined;
      void closeWarmupConnection(ready.connection);
      return undefined;
    }
    if (ready.idleTimer) clearTimeout(ready.idleTimer);
    warmupStandby = undefined;
    ready.connection.rebindHandlers(handlers);
    return ready.connection;
  }

  async function stopWarmup(): Promise<void> {
    warmupEpoch += 1;
    invalidateWarmup();
    const task = warmupTask;
    const pending = [...warmupClosings];
    if (task) pending.push(task.catch(() => undefined));
    const roles = closeRoleTurns();
    if (!pending.length) return roles;
    // The generation bump already prevents a spawn or publish after this
    // point, so teardown waits finitely instead of following discovery.
    await Promise.race([
      Promise.allSettled(pending),
      new Promise<void>(resolve => { const timer = setTimeout(resolve, WARMUP_STOP_TIMEOUT_MS); timer.unref?.(); }),
    ]);
    await roles;
  }

  function requestWarmup(expectedEpoch = warmupEpoch): void {
    if (!warmupEnabled || expectedEpoch !== warmupEpoch) return;
    const epoch = expectedEpoch;
    const start = () => { if (epoch === warmupEpoch) startWarmup(); };
    // The startup refresh already runs a discovery connection. Warm up after
    // it settles so two ACP processes never race for the same state.
    const refresh = startupRefresh;
    if (refresh) void refresh.then(start, start);
    else start();
  }

  // A side routing id shares its parent's runtime entry, so a new one-shot id
  // never spawns a fresh process. Only a full owner close tears it down.
  const lifecycle: OmpSessionLifecycle = new OmpSessionLifecycle(owner => runtimes.close(owner), async id => {
    if (id) await cleanup.releaseSession(id);
  }, ownerRoutingId, event => {
    diagnostics.record(`lifecycle.close.${event.reason}`, 0);
    if (process.env.OMP_ACP_TRACE === "1") console.error("[ACP lifecycle]", JSON.stringify({ ...event, activeHosts: activeHosts.size }));
  }, (id, modelId, retained, scope) => {
    const cwd = process.cwd(), wireMode = currentPermissionProfile().wireMode;
    const live = runtimes.peek(id);
    if (live) return live.runtime.hasWarmServerManagedContext(id, modelId, cwd, wireMode, scope);
    return retained?.catalogModelId === modelId && retained.cwd === cwd && retained.wireMode === wireMode;
  }, (id, scope) => runtimes.peek(id)?.runtime.invalidateNavigation(id, scope));
  function configureRuntime(runtime: AntigravityRuntime) {
    instrumentRuntime(runtime, diagnostics);
    runtime.setAccountStore(accountStore);
    runtime.setCurrentAccount(currentAccountId);
    runtime.setLoginCliPath(() => selectedLaunchPlan?.cliPath);
  }

  const runtimes = new SessionRuntimePool(() => {
    // A delayed spawn on a leased bundle must use the policy it was created for.
    const bundleAutoApprove = currentPermissionProfile().autoApproveProcess;
    const ownedConnections = new Set<TierConnection>();
    const runtime = new AntigravityRuntime((options: ConstructorParameters<typeof TierConnection>[0]) => {
      const requested = {
        ...options,
        ompNativeTools: toolPolicy.nativeTools,
        ompDebugToolUpdates: toolPolicy.debugToolUpdates,
        ompUsageMode: contextSettings.defaults.usageMode ?? DEFAULT_USAGE_MODE,
        ompCleanup: cleanup,
        ompDiagnostics: diagnostics,
      };
      const prepared = prepareSpawn(requested, false, bundleAutoApprove);
      // A warmed standby is reused only for this exact target, cwd, permission
      // process flag, tool policy and usage mode; otherwise it was closed and
      // this request spawns cold.
      const connection = takeWarmup(prepared.signature, options.handlers) ?? createConnection(prepared.options);
      if (prepared.options.accountGeminiHome) connectionHomes.set(connection, prepared.options.accountGeminiHome);
      connections.add(connection);
      ownedConnections.add(connection);
      void connection.process.exited.finally(() => {
        connections.delete(connection);
        ownedConnections.delete(connection);
      });
      return connection;
    }, currentPermissionProfile().wireMode, sessionStore);
    configureRuntime(runtime);
    return {
      runtime,
      autoApproveProcess: bundleAutoApprove,
      provider: createAntigravityProvider(runtime).provider,
      isBusy: () => [...ownedConnections].some(connection => connection.activePrompts > 0),
    };
  }, (bundle, id, reason) => lifecycle.disposeRuntime(id, bundle, () => bundle.runtime.close(), reason), {
    timeoutMs: idleTimeoutMs,
    maxIdleEntries: maxIdleEntries === 0 ? 0 : () => Math.max(1, activeHosts.size) + maxIdleEntries - 1,
    isPinned: id => {
      if (id !== undefined) for (const host of activeHosts) if (host.currentOwnerId === id) return true;
      return false;
    },
    canDispose: bundle => !bundle.isBusy(),
  });

  async function syncFollowedPermissions(cwd?: string): Promise<void> {
    if (permissionPreference !== "follow") return;
    const nextMode = resolveAdapterPermissionMode("follow", path.dirname(stateDir), cwd ?? process.cwd());
    if (nextMode !== permissionMode) {
      permissionMode = nextMode;
      invalidateWarmup();
    }
    // An owner skipped by the last sweep may now be idle. The pool checks
    // both leases and outstanding prompts before visiting each idle bundle.
    const desired = currentPermissionProfile();
    const updates: Promise<void>[] = [];
    await runtimes.closeIdleMatching(bundle => {
      if (bundle.autoApproveProcess !== desired.autoApproveProcess) return true;
      updates.push(bundle.runtime.setPermissionMode(desired.wireMode).catch(() => undefined));
      return false;
    });
    await Promise.all(updates);
  }

  async function acquireRuntimeChecked(ownerId?: string): Promise<ReturnType<typeof runtimes.acquire>> {
    // Another owner may have noticed a change while this bundle was busy.
    // Never rely on a wire-mode update to undo a process-level permission flag.
    for (let attempt = 0; attempt < 4; attempt++) {
      await syncFollowedPermissions();
      const desiredAutoApprove = currentPermissionProfile().autoApproveProcess;
      const existing = runtimes.peek(ownerId);
      if (existing && existing.autoApproveProcess !== desiredAutoApprove) {
        if (!await runtimes.closeIdle(ownerId)) {
          throw new Error("Antigravity permission policy changed during a turn. Retry when the session is idle.");
        }
        continue;
      }
      const lease = await runtimes.acquireWhenReady(ownerId);
      if (lease.value.autoApproveProcess === currentPermissionProfile().autoApproveProcess) return lease;
      lease.release();
      await runtimes.close(ownerId, "explicit");
    }
    throw new Error("Antigravity permission policy changed during startup. Retry the request.");
  }

  roleModels.push(IMAGE_MODEL);

  async function generateImage(model: { id: string }, request: ImageRequest, options?: ImageOptions) {
    if (engine.disposed) throw new Error("Antigravity ACP is shutting down.");
    if (managedUpdateActive) throw new Error("Antigravity ACP runtime update is in progress. Retry when it finishes.");
    if (model.id !== IMAGE_MODEL.id) throw new Error(`Unsupported Antigravity image model: ${model.id}`);
    const controller = new AbortController();
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const home = currentAccountGeminiHome();
    const turn = generateAcpImage(request, { ...options, signal }, {
      async prepare(apiKey) { await requireAcpAuth(apiKey); await prepareRuntime(); },
      spawn: opts => spawnConnection({ ...opts, accountGeminiHome: home, ompCleanup: cleanup }, true),
      acpDir: path.resolve(resolveAntigravityAcpDirectory(profileEnvFor(home))),
      credentialKey: currentRoleCredentialKey,
      ...(warmupEnabled ? { reuse: warmImagePool } : {}),
    }).finally(() => roleTurns.delete(controller));
    roleTurns.set(controller, turn);
    return turn;
  }

  async function stopQuotaProbe(): Promise<void> {
    const probe = managedQuota?.probe;
    probe?.controller.abort();
    await probe?.promise;
  }

  // Logout, policy changes and a full shutdown all land here: a standby must
  // never outlive the pool it would serve.
  async function closePool() {
    await stopWarmup();
    await stopQuotaProbe();
    lifecycle.clearAllServerManagedMarks();
    await lifecycle.closeAll();
    await runtimes.closeAll();
  }

  const routing = new TranscriptRouting();
  function registerAllHostProviders() {
    for (const host of activeHosts) host.tryRegisterProvider();
  }

  let invalidateCatalog = () => {};
  const auth = new OmpAuthCoordinator({
    connections,
    stateDir,
    isPoolBusy: () => roleTurns.size > 0 || runtimes.values().some(bundle => bundle.isBusy()),
    logoutAllRuntimes: async () => {
      lifecycle.clearAllServerManagedMarks();
      // A runtime must not clear shared state while another runtime is still
      // alive. The auth coordinator clears credentials after closeAllRuntimes.
      await Promise.all(runtimes.values().map(bundle => bundle.runtime.logout({ clearSharedState: false })));
      // Finish the Antigravity-side cleanup even when the pool is empty,
      // instead of instantiating a runtime just to log it out.
      await sessionStore.clear();
    },
    clearSessions: () => sessionStore.clear(),
    clearCredentials: request => {
      if (request?.kind === "login") {
        // Only the profile being signed in loses its stored login; every
        // other registered account and its token files stay intact.
        if (request.accountId && request.accountId !== "primary") {
          clearAntigravityAccountCredentials(accountStore.homeOf(request.accountId));
        } else {
          clearAntigravityAccountCredentials(accountStore.primaryProfileHome());
        }
        return;
      }
      // Local logout clears only adapter-owned profiles and accounts. The
      // legacy global ACP tree and agy CLI token belong to pre-profile logins
      // and are removed only by an explicit `logout --global`.
      const accounts = accountStore.list();
      const accountIds = new Set(accounts.map(a => a.id));
      for (const a of accounts) clearAntigravityAccountCredentials(accountStore.homeOf(a.id));
      clearAntigravityAccountCredentials(accountStore.primaryProfileHome());
      if (request?.kind === "logout" && request.global === true) clearAntigravityLegacyGlobalCredentials();
      try {
        for (const name of fs.readdirSync(accountStore.accountsRoot)) {
          if (accountIds.has(name)) continue;
          fs.rmSync(path.join(accountStore.accountsRoot, name), { recursive: true, force: true });
        }
      } catch {}
      for (const a of accounts) accountStore.remove(a.id);
      currentAccountId = undefined;
      for (const b of runtimes.values()) b.runtime.setCurrentAccount(undefined);
    },
    clearAccountLogoutMarker: accountId => {
      const home = accountStore.homeOf(accountId);
      try { clearAntigravityLogoutMarker(path.join(home, "antigravity-acp")); } catch {}
      try { clearAntigravityLogoutMarker(path.join(home, ".gemini", "antigravity-acp")); } catch {}
    },
    clearPrimaryLogoutMarker: () => {
      const home = accountStore.primaryProfileHome();
      try { clearAntigravityLogoutMarker(path.join(home, "antigravity-acp")); } catch {}
      try { clearAntigravityLogoutMarker(path.join(home, ".gemini", "antigravity-acp")); } catch {}
    },
    closeAllRuntimes: closePool,
    stopSharedDaemons: async () => { await stopSharedDaemons(stateDir); },
    onSyncProvider: () => { for (const host of activeHosts) host.syncProviderRegistration(); },
    onCatalogInvalidate: () => invalidateCatalog(),
  });

  // onSyncProvider only fires when the OMP fallback marker changes. Both
  // login entry points must also discard quota fetched during sign-in.
  const noteLoginSucceeded: OmpAuthCoordinator["noteLoginSucceeded"] = attempt => {
    auth.noteLoginSucceeded(attempt);
    invalidateQuota();
  };

  const notifyAcpCompactions = async (ctx: OmpCommandContext) => {
    const transcriptId = ctx?.sessionManager?.getSessionId?.();
    if (!transcriptId) return;
    const routedId = routing.resolve(transcriptId);
    const saved = await sessionStore.get(ownerRoutingId(routedId) ?? routedId).catch(() => undefined);
    if (!saved) return;
    for (const connection of connections) {
      for (const notice of connection.takeCompactionNotices?.(saved.acpSessionId) ?? []) {
        try { ctx.ui.notify(formatCompactionNotice(notice), notice.status === "failed" ? "warning" : "info"); }
        catch { /* A notification failure must not affect inference. */ }
      }
    }
  };
  const permissionTool = {
    name: PERMISSION_TOOL_NAME,
    label: "Antigravity ACP Permission",
    description: "Answer a pending Antigravity permission request.",
    parameters: Type.Object({ requestId: Type.String({ minLength: 1 }) }),
    async execute(_id: string, params: { requestId: string }, _signal: unknown, _update: unknown, ctx: OmpCommandContext) {
      const request = runtimes.values().map(bundle => bundle.runtime.getPermission(params.requestId)).find(Boolean);
      if (!request) throw new Error("Permission request expired or missing");
      await syncFollowedPermissions();
      const decision = await resolvePermissionDecision(request, ctx, permissionMode);
      return {
        content: [{ type: "text", text: decision.text }],
        details: { kind: PERMISSION_RESULT_KIND, requestId: request.id, optionId: decision.optionId, cancelled: decision.cancelled },
      };
    },
  };

  const catalogStore = new CatalogStore(
    cachePath,
    cleanup,
    prepareRuntime,
    offlineFallbackModels,
    requireAcpAuth,
    opts => {
      // Shared discovery can finish preparing after its last waiter has left.
      if (engine.disposed) throw new Error("Antigravity ACP adapter is closed.");
      return spawnConnection({
        ...opts,
        accountGeminiHome: opts.accountGeminiHome ?? currentAccountGeminiHome(),
        ompNativeTools: toolPolicy.nativeTools,
      });
    },
    {
      scope: credentialScope,
      accountHome: apiKey => accountHomeForId(accountIdForCredential(apiKey)),
    },
  );
  let initialModels: ConfiguredCatalogModel[];
  try {
    initialModels = catalogStore.loadInitialOrCached(contextSettings);
  } catch (error) {
    console.warn("[antigravity-acp] Context budgets do not fit the catalog; using model defaults.", error instanceof Error ? error.message : String(error));
    contextSettings = { defaults: { usageMode: contextSettings.defaults.usageMode }, models: {} };
    try {
      initialModels = catalogStore.loadInitialOrCached(contextSettings);
    } catch {
      initialModels = catalogStore.projectWithSettings(offlineFallbackModels(), contextSettings, false);
    }
  }
  invalidateCatalog = () => {
    // The next session_start must discover the new account instead of reusing
    // the previous account's memoized startup refresh. Invalidate the
    // generation first so an older refresh cannot publish after this point.
    startupGeneration++;
    startupRefresh = undefined;
    // Quota is account-scoped too: an in-flight probe or a cached snapshot
    // from the previous account must not answer for the new one.
    invalidateQuota();
    catalogStore.invalidate();
    try {
      initialModels = catalogStore.loadInitialOrCached(contextSettings);
    } catch {
      initialModels = catalogStore.projectWithSettings(offlineFallbackModels(), contextSettings, false);
    }
    registerAllHostProviders();
  };

  // A model selection is the first moment the next turn's target is known.
  // Only this provider's selection warms; another provider's selection must
  // never spawn an ACP process.
  const isAntigravitySelection = (event: unknown): boolean => {
    if (typeof event !== "object" || event === null) return false;
    const model: unknown = Reflect.get(event, "model");
    const modelRecord = typeof model === "object" && model !== null ? model : undefined;
    const provider = Reflect.get(event, "provider") ?? Reflect.get(event, "providerId")
      ?? (modelRecord ? Reflect.get(modelRecord, "provider") ?? Reflect.get(modelRecord, "api") : undefined);
    if (typeof provider === "string" && provider.length > 0) return provider === "antigravity-acp-provider";
    const id = Reflect.get(event, "modelId") ?? (modelRecord ? Reflect.get(modelRecord, "id") : undefined);
    return typeof id === "string"
      && (catalogStore.upstreamModels.has(id) || catalogStore.currentModels.some(candidate => candidate.id === id));
  };

  interface ManagedQuota {
    cacheKey: string;
    cached?: QuotaSnapshotWithIdentity & { at: number };
    failedAt?: number;
    probe?: { promise: Promise<void>; controller: AbortController };
  }
  let managedQuota: ManagedQuota | undefined;
  let quotaGeneration = 0;

  const readCurrentRuntimeSource = () => {
    try {
      return loadRuntimeSourcePreference(stateDir);
    } catch {
      return adapterConfig.runtimeSource;
    }
  };

  function quotaCacheKey(): string {
    return createHash("sha256").update(JSON.stringify([
      quotaGeneration, readCurrentRuntimeSource(), process.env.AGY_ACP_BIN, currentRoleCredentialKey(),
    ])).digest("hex");
  }

  function invalidateQuota(): void {
    quotaGeneration++;
    quotaUsageProvider.invalidate?.();
    const probe = managedQuota?.probe;
    managedQuota = undefined;
    probe?.controller.abort();
  }

  // The probe runs on its own signal. OMP's 10-second usage deadline must stop
  // the caller from waiting, not kill the managed runtime mid-unpack, or every
  // poll would repeat the same cold start and timeout.
  async function refreshManagedQuota(
    state: ManagedQuota, launch: DirectCommand, signal: AbortSignal, email: string | undefined, home: string,
  ): Promise<void> {
    let runtime: AntigravityRuntime | undefined;
    try {
      runtime = new AntigravityRuntime(
        options => spawnConnection({ ...options, launch, accountGeminiHome: home, ompCleanup: cleanup }, true),
        currentPermissionProfile().wireMode,
      );
      const snapshot = await runtime.quota(undefined, signal);
      if (!signal.aborted) state.cached = { snapshot, email, at: Date.now() };
    } catch {
      if (!signal.aborted) state.failedAt = Date.now();
    } finally {
      await runtime?.close().catch(() => undefined);
    }
  }

  function waitForManagedQuota(
    probe: Promise<void>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    if (!signal) return probe;
    if (signal.aborted) return Promise.resolve();
    const { promise, resolve } = Promise.withResolvers<void>();
    const settle = () => resolve();
    signal.addEventListener("abort", settle, { once: true });
    void probe.then(settle);
    return promise.finally(() => signal.removeEventListener("abort", settle));
  }

  function mirrorGcpSettingsForCliQuota(home: string): void {
    const legacyDir = path.join(home, "antigravity-acp");
    if (isAntigravityLoggedOut(legacyDir)) return;
    const source = path.join(legacyDir, "settings.json");
    const targetDir = path.join(home, ".gemini", "antigravity-acp");
    const target = path.join(targetDir, "settings.json");
    if (fs.existsSync(target)) return;
    try {
      const bytes = fs.readFileSync(source);
      const parsed: unknown = JSON.parse(bytes.toString("utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      const gcp = (parsed as Record<string, unknown>).gcp;
      if (!gcp || typeof gcp !== "object" || Array.isArray(gcp)) return;
      const project = (gcp as Record<string, unknown>).project;
      if (typeof project !== "string" || !project.trim()) return;
      fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
      const temporary = `${target}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, bytes, { mode: 0o600 });
        fs.renameSync(temporary, target);
      } finally {
        fs.rmSync(temporary, { force: true });
      }
    } catch {}
  }

  async function loadQuotaSnapshot(signal?: AbortSignal): Promise<QuotaSnapshotWithIdentity | undefined> {
    const usingApiKey = Boolean(usableApiKey(process.env.GEMINI_API_KEY));
    const home = currentAccountGeminiHome();
    const cacheKey = quotaCacheKey();
    if (managedQuota && managedQuota.cacheKey !== cacheKey) {
      const stale = managedQuota;
      managedQuota = undefined;
      stale.probe?.controller.abort();
    }
    // Derive quota from the plan that inference will spawn. Before the plan
    // exists, inspect the same order without writing a wrapper or a record.
    const plan = selectedLaunchPlan ?? await inspectRuntimeLaunchPlan(stateDir, { signal }).catch(() => undefined);
    if (signal?.aborted || cacheKey !== quotaCacheKey()) return undefined;
    const source = plan ? quotaSourceForPlan(plan) : undefined;
    if (!plan || !source) return undefined;
    if (source.kind === "cli") {
      const profileEnv = profileEnvFor(home);
      if (syncAntigravityAccountCliToken(home, { respectLogoutMarker: true })) invalidateWarmup();
      const cliAuth = inspectAntigravityCliQuotaAuth(home, profileEnv);
      if (cliAuth === "none") return undefined;
      if (cliAuth === "gcp-adc") mirrorGcpSettingsForCliQuota(home);
      const email = usingApiKey ? undefined : await antigravityAccountEmail("cli", home).catch(() => undefined);
      if (signal?.aborted || cacheKey !== quotaCacheKey()) return undefined;
      return {
        snapshot: await fetchCliQuota(
          source.cliPath,
          signal,
          quotaProbeEnv(home, profileEnv, { preserveGcpAdc: cliAuth === "gcp-adc" }),
        ),
        email,
      };
    }
    // Quota keeps the local-login credential route: OMP's usage provider has no
    // credential parameter, so an OMP-stored API key is not forwarded here.
    if (!(await authReady(() => plan.source, { primaryHome: home, env: profileEnvFor(home) }))) return undefined;
    if (signal?.aborted || cacheKey !== quotaCacheKey()) return undefined;
    const state: ManagedQuota = managedQuota ??= { cacheKey };
    if (state.cached && Date.now() - state.cached.at < MANAGED_QUOTA_CACHE_TTL_MS) return state.cached;
    if (!state.probe && (!state.failedAt || Date.now() - state.failedAt >= MANAGED_QUOTA_RETRY_MS)) {
      const email = usingApiKey ? undefined : await antigravityAccountEmail("managed-acp", home).catch(() => undefined);
      if (signal?.aborted || cacheKey !== quotaCacheKey()) return undefined;
      // The short-lived ACP session uses the exact verified launch record from
      // the same plan as inference, never a direct fixture-style command.
      const controller = new AbortController();
      const probe = { promise: refreshManagedQuota(state, resolveLaunchTarget(plan), controller.signal, email, home), controller };
      state.probe = probe;
      void probe.promise.finally(() => {
        state.probe = undefined;
      });
    }
    if (state.probe) await waitForManagedQuota(state.probe.promise, signal);
    return state.cached;
  }
  const quotaUsageProvider = createQuotaUsageProvider({
    loadSnapshot: loadQuotaSnapshot,
    cacheKey: quotaCacheKey,
    // OMP can reuse a persisted report across invocations without calling
    // fetchUsage. Scope its numeric version to the route as well (48 bits).
    get cacheVersion() { return Number.parseInt(quotaCacheKey().slice(0, 12), 16); },
    modelIds: () => catalogStore.currentModels.map(model => model.id),
  });

  const commandDeps: Omit<CommandControllerDeps, "auth"> = {
    configPath,
    contextPath,
    toolPolicyPath,
    ompAgentDir: path.dirname(stateDir),
    cleanup,
    connections,
    catalog: catalogStore,
    prepareRuntime,
    authRuntimeSource,
    getContextSettings: () => contextSettings,
    // A standby carries the policy it was warmed under; any policy or
    // permission change evicts it so the next turn negotiates fresh state.
    setContextSettings: next => { contextSettings = next; invalidateWarmup(); },
    getToolPolicy: () => toolPolicy,
    setToolPolicy: next => { toolPolicy = next; invalidateWarmup(); },
    setPermissionModeState: mode => {
      permissionPreference = mode as AdapterPermissionMode;
      permissionMode = resolveAdapterPermissionMode(permissionPreference, path.dirname(stateDir), process.cwd());
      invalidateWarmup();
    },
    syncFollowedPermissions,
    getRuntimeForSession: sessionId => runtimes.get(sessionId),
    acquireRuntimeForSession: sessionId => runtimes.acquire(sessionId),
    acquireRuntimeForSessionAsync: acquireRuntimeChecked,
    peekRuntimeForSession: sessionId => runtimes.peek(sessionId),
    getSavedSessionCount: savedSessionCount,
    resolveSessionId: id => routing.resolve(id),
    getPermissionMode: () => permissionMode,
    peekPermissionMode: () => permissionPreference === "follow"
      ? resolveAdapterPermissionMode("follow", path.dirname(stateDir), process.cwd())
      : permissionMode,
    getPermissionPreference: () => permissionPreference,
    getAllRuntimes: () => runtimes.values(),
    closeAllRuntimes: closePool,
    isSharedDaemonEnabled: () => resolveSharedDaemonEnabled(adapterConfig.sharedDaemon),
    getSharedDaemonConfigured: () => adapterConfig.sharedDaemon,
    async setSharedDaemon(enabled) {
      adapterConfig = { ...adapterConfig, sharedDaemon: enabled };
      invalidateWarmup();
      await closePool();
    },
    inspectSharedDaemons: () => inspectSharedDaemons(stateDir),
    accountStore,
    setCurrentAccount: id => {
      if (currentAccountId === id) return;
      currentAccountId = id;
      invalidateWarmup();
      invalidateQuota();
      invalidateCatalog();
      for (const b of runtimes.values()) b.runtime.setCurrentAccount(id);
    },
    getCurrentAccount: () => currentAccountId,
    closeAccountProcesses: async accountId => {
      const home = accountId === "primary" ? accountStore.primaryProfileHome() : accountStore.homeOf(accountId);
      const results = await Promise.allSettled(
        runtimes.values().map(bundle => bundle.runtime.closeAccount?.(accountId) ?? Promise.resolve()),
      );
      invalidateWarmup();
      await Promise.allSettled([...warmupClosings]);
      await closeRoleTurns();
      const failed = results.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      const alive = [...connections].filter(connection => connectionHomes.get(connection) === home && connection.process?.alive);
      if (alive.length > 0) {
        throw new Error("Antigravity ACP is still running; credentials were not removed. Close it and retry logout.");
      }
    },
    inspectLaunchPlan: () => inspectRuntimeLaunchPlan(stateDir),
    getRuntimeSetup: () => inspectRuntimeSetup({ configPath }),
    getRuntimeSourcePreference: readCurrentRuntimeSource,
    getLastToolAudit: () => lastToolAudit,
    getDiagnosticsStatus: () => diagnostics.status(),
    isWarmupEnabled: () => warmupEnabled,
    async updateManagedRuntime({ checkOnly, onProgress }) {
      const runtimeSource = loadAdapterConfig(configPath).runtimeSource;
      let plan: RuntimeLaunchPlan | undefined;
      try {
        plan = await inspectRuntimeLaunchPlan(stateDir);
      } catch (error) {
        if (runtimeSource === "cli") throw error;
      }
      if (plan && (plan.source === "env" || plan.source === "cli")) {
        return {
          mode: checkOnly ? "check" : "update",
          channel: plan.source,
          ...(plan.cliVersion ? { installedVersion: plan.cliVersion } : {}),
          message: `The active runtime is managed externally (${plan.source}). Update it with its own installer; no managed runtime was downloaded.`,
        };
      }
      const channel: "managed" | "managed-acp" =
        runtimeSource === "managed-acp" || (runtimeSource === "auto" && plan?.source === "managed-acp")
          ? "managed-acp"
          : "managed";
      if (checkOnly) {
        if (channel === "managed-acp") {
          const status = await checkAntigravityAcpUpdate(true, { configPath, mode: "managed" });
          return {
            mode: "check",
            channel: "managed-acp",
            ...(status.installedVersion ? { installedVersion: status.installedVersion } : {}),
            approvedVersion: status.approvedVersion,
            latestVersion: status.latestVersion,
            updateAvailable: status.updateAvailable,
            approvalPending: status.approvalPending,
            message: status.updateAvailable
              ? `Managed ACP runtime ${status.approvedVersion} is available. Run /antigravity-acp update to install it.`
              : "Managed ACP runtime is up to date with the signed manifest.",
          };
        }
        const status = await checkManagedAgyCliUpdate(true, { configPath });
        return {
          mode: "check",
          channel: "managed",
          ...(status.installedVersion ? { installedVersion: status.installedVersion } : {}),
          approvedVersion: status.approvedVersion,
          latestVersion: status.latestVersion,
          updateAvailable: status.updateAvailable,
          approvalPending: status.approvalPending,
          message: status.updateAvailable
            ? `Managed agy CLI ${status.approvedVersion} is available. Run /antigravity-acp update to install it.`
            : "Managed agy CLI is up to date with the Google manifest.",
        };
      }
      if (managedUpdateActive) throw new Error("An Antigravity ACP runtime update is already in progress.");
      managedUpdateActive = true;
      try {
        if (roleTurns.size > 0 || activeStreams > 0 || runtimes.values().some(bundle => bundle.isBusy())) {
          throw new Error("Wait for active Antigravity requests to finish before updating the managed runtime.");
        }
        const updated = channel === "managed"
          ? await updateManagedAgyCli(onProgress, { configPath })
          : await updateAntigravityAcpRuntime(onProgress, { configPath, mode: "managed" });
        if (updated.changed) {
          await closePool();
          await stopSharedDaemons(stateDir);
          invalidateQuota();
          invalidateCatalog();
          readiness = undefined;
          launchPlan = undefined;
          selectedLaunchPlan = undefined;
        }
        return {
          mode: "update",
          channel,
          installedVersion: updated.version,
          changed: updated.changed,
          message: channel === "managed"
            ? updated.changed
              ? `Managed agy CLI updated to ${updated.version}. Subsequent turns will launch the updated binary.`
              : `Managed agy CLI ${updated.version} is already installed and verified.`
            : updated.changed
              ? `Managed Antigravity ACP runtime updated to ${updated.version}. Subsequent turns will launch the updated binary.`
              : `Managed Antigravity ACP runtime ${updated.version} is already installed and verified.`,
        };
      } finally {
        managedUpdateActive = false;
      }
    },
    onModelsUpdated: models => {
      initialModels = models;
      registerAllHostProviders();
    },
  };

  roleModels.push(WEB_SEARCH_MODEL);

  type HostOptions = Omit<OmpStreamOptions, "ompSessionContinuity" | "ompNavigation"> & {
    providerSessionState?: Map<string, OmpProviderSessionState>;
  };

  async function prepareChatModel(id: string, options: OmpStreamOptions) {
    const { signal, apiKey } = options;
    signal?.throwIfAborted();
    catalogStore.useCredential(apiKey);
    await requireAcpAuth(apiKey);
    signal?.throwIfAborted();
    await diagnostics.measure("runtime.prepare", prepareRuntime);
    signal?.throwIfAborted();
    if (!catalogStore.upstreamModels.has(id) && !catalogStore.hasUpstreamCatalog) {
      if (!options.oneOff) await syncFollowedPermissions();
      // Publish first-use discovery to attached hosts as well as the lookup map.
      initialModels = await catalogStore.refresh(contextSettings, apiKey);
      registerAllHostProviders();
      if (initialModels.length > 0) void syncOmpModelWhitelist();
    }
    signal?.throwIfAborted();
    const original = catalogStore.upstreamModels.get(id);
    if (!original) throw new Error(`Antigravity model was not discovered: ${id}. Run /antigravity-acp refresh.`);
    return selectRuntimeModel(original, options.reasoning);
  }

  async function forwardStream(id: string, stream: PiEventWriter["stream"], output: PiEventWriter) {
    for await (const event of stream) {
      const message = "message" in event ? event.message : "partial" in event ? event.partial : undefined;
      if (message?.usage) applyApiCostEstimate(id, message.usage, message.timestamp ?? Date.now());
      output.stream.push(event);
    }
    output.stream.end();
  }

  function startOneOff(id: string, context: Context, options: HostOptions, output: PiEventWriter) {
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
    const {
      providerSessionState: _state, sessionId: _id, parentSessionId: _parent,
      ompSessionContinuity: _continuity, ompNavigation: _navigation, ...request
    }: HostOptions & OmpStreamOptions = options;
    request.signal = signal;
    request.accountId = parseAccountAuthMarker(options.apiKey) ?? currentAccountId;
    // Defer preparation until the engine can cancel and await the entire task.
    const task = Promise.resolve().then(async () => {
      let runtime: AntigravityRuntime | undefined;
      const exits: Promise<unknown>[] = [];
      try {
        if (engine.disposed) throw new Error("Antigravity ACP adapter is closed.");
        const model = await waitForPreparation(prepareChatModel(id, request), signal);
        signal.throwIfAborted();
        runtime = new AntigravityRuntime(opts => {
          signal.throwIfAborted();
          const connection = spawnConnection({
            ...opts, ompNativeTools: "disabled", ompCleanup: cleanup, ompDiagnostics: diagnostics,
            ompUsageMode: contextSettings.defaults.usageMode ?? DEFAULT_USAGE_MODE,
          }, true);
          exits.push(connection.process.exited);
          return connection;
        }, "default");
        configureRuntime(runtime);
        const writer = runtime.stream(model, context, request);
        await forwardStream(id, writer.stream, output);
      } catch (error) {
        output.fail(classifyAcpFailure(error), signal.aborted);
      } finally {
        // Only the request owns this runtime. Never close it from the prompt
        // queue or from an MCP callback that the queue itself is awaiting.
        try { await runtime?.close(); }
        finally { await Promise.allSettled(exits); }
      }
    }).finally(() => roleTurns.delete(controller));
    roleTurns.set(controller, task);
    void task.catch(error => console.warn("[antigravity-acp] One-off cleanup failed:", error));
  }

  // Each registration gets a fresh config snapshot but the same stream and
  // oauth identities, even if a host wraps/mutates the config it receives.
  const provider = {
    generateImage,
    api: "antigravity-acp-provider",
    baseUrl: "acp://antigravity",
    async webSearch(params: WebSearchParams) {
      if (engine.disposed) throw new Error("Antigravity ACP adapter is closed.");
      if (managedUpdateActive) throw new Error("Antigravity ACP runtime update is in progress. Retry when it finishes.");
      const controller = new AbortController();
      const pending = runWebSearch(params, {
        requireAuth: requireAcpAuth, prepareRuntime, signal: controller.signal,
        connect: cwd => spawnConnection({ cwd, accountGeminiHome: currentAccountGeminiHome(), ompNativeTools: "search", ompDebugToolUpdates: true, ompCleanup: cleanup }, true),
        credentialKey: currentRoleCredentialKey,
        ...(warmupEnabled ? { reuse: warmSearchPool } : {}),
      });
      roleTurns.set(controller, pending);
      return pending.finally(() => { roleTurns.delete(controller); });
    },
    usage: quotaUsageProvider,
    async fetchDynamicModels() {
      // OMP may call this during startup, even for another provider.
      // Network discovery is reserved for explicit refresh or first ACP use.
      return withRoleModels(catalogStore.getDynamicModels(contextSettings));
    },
    streamSimple(
      model: { id: string },
      context: { tools?: Tool[]; systemPrompt?: string | string[]; messages: Message[] },
      options: HostOptions = {},
    ) {
      const instructions = Array.isArray(context.systemPrompt) ? context.systemPrompt.join("\n\n") : context.systemPrompt;
      const inputTools = toolDeclarations(restoreOmpToolDescriptions(context.tools ?? [], instructions));
      let tools: Tool[];
      const cached = cachedToolProjection;
      // A standalone catalog must not replace the foreground tool audit.
      const revision = options.oneOff === true ? undefined : toolProjectionMemo(inputTools, () => String(++toolRevision));
      if (revision === undefined) {
        tools = inputTools;
      } else if (cached && cached.revision === revision) {
        tools = cached.tools;
        lastToolAudit = cached.audit;
      } else {
        tools = stableTools(inputTools);
        const bridged = tools.filter(tool => tool.name !== PERMISSION_TOOL_NAME);
        const omitted: Array<{ name: string; reason: string }> = planToolProjection(tools);
        const omittedNames = new Set(omitted.map(tool => tool.name));
        const available = bridged.filter(tool => !omittedNames.has(tool.name));
        lastToolAudit = {
          offered: bridged.map(tool => tool.name),
          available: available.map(tool => tool.name),
          omitted,
        };
        cachedToolProjection = { revision, tools, audit: lastToolAudit };
      }
      const routedContext: Context = {
        ...context,
        tools,
        messages: normalizeOmpSystemDeltas(context.messages),
        // Preserve OMP's complete instruction. Projection guidance and the
        // task-to-omp_task mapping travel through the ACP system-append
        // channel once per session; no duplicate paragraph belongs here.
        systemPrompt: instructions,
      };
      if (options.oneOff !== true && process.env.OMP_ACP_TRACE === "1") {
        console.error("[ACP tools]", JSON.stringify(lastToolAudit));
      }
      // OMP needs a stream synchronously. Defer runtime setup behind it so
      // loading/selecting/listing models performs no ACP process activity.
      const deferred = new PiEventWriter(model);
      if (managedUpdateActive) {
        deferred.fail(classifyAcpFailure(new Error("Antigravity ACP runtime update is in progress. Retry when it finishes.")), false);
        return deferred.stream;
      }
      try {
        accountIdForCredential(options.apiKey);
      } catch (error) {
        deferred.fail(classifyAcpFailure(error), false);
        return deferred.stream;
      }
      if (options.oneOff === true) {
        startOneOff(model.id, routedContext, options, deferred);
        return deferred.stream;
      }
      const routingId = options.sessionId;
      const route = resolveSessionRoute(routingId, options.parentSessionId);
      const ownerId = route.kind === "shadow" ? route.parentRoutingId : route.routingId || undefined;
      let replacedOwner: OmpProviderSessionState | undefined;
      const ticket = lifecycle.capture(routingId, options.providerSessionState,
        previous => { replacedOwner = previous; });
      const routingAttempt: RoutingAttempt | undefined = routing.noteStream(routingId, ticket.scope, replacedOwner);
      const ompNavigation = lifecycle.captureNavigation(ticket, routedContext, streamNavigationSource(activeHosts, routing, routingAttempt));
      const ompArtifactsDir = sessionArtifactsDir(activeHosts, routing, routingAttempt);
      const ompSessionContinuity = lifecycle.continuity(ticket);
      let routingFailed = false;
      activeStreams++;
      void (async () => {
        try {
          if (options.signal?.aborted) throw new Error("ACP request cancelled before startup");
          await lifecycle.ready(ticket);
          if (ompNavigation && !ompNavigation.isCurrent()) throw new Error("OMP request superseded by navigation before ACP startup");
          const selected = await prepareChatModel(model.id, options);
          await lifecycle.ready(ticket);
          const lease = await acquireRuntimeChecked(ownerId);
          const { runtime, provider } = lease.value;
          try {
            lifecycle.attach(ticket, lease.value);
            await runtime.setPermissionMode(currentPermissionProfile().wireMode);
            const stream = provider.streamSimple(selected, routedContext, {
              ...options, sessionId: routingId,
              accountId: parseAccountAuthMarker(options.apiKey) ?? currentAccountId,
              ompSessionContinuity, ompNavigation, ompArtifactsDir,
            });
            await forwardStream(model.id, stream, deferred);
            if (process.env.OMP_ACP_TRACE === "1") {
              try {
                const snapshot = await runtime.snapshot();
                console.error("[ACP bridge]", JSON.stringify(snapshot.processes.map((item: { mcpHttp: boolean; omittedTools: unknown[] }) => ({ mcpHttp: item.mcpHttp, omittedTools: item.omittedTools }))));
              } catch { /* Trace output must never fail a completed turn. */ }
            }
            routing.noteSuccess(routingAttempt);
          } finally { lease.release(); }
        } catch (error) {
          routingFailed = true;
          deferred.fail(classifyAcpFailure(error), options.signal?.aborted === true);
        } finally {
          if (routingFailed) routing.noteFailure(routingAttempt);
          lifecycle.finish(ticket);
          activeStreams--;
        }
      })();
      return deferred.stream;
    },
    oauth: {
      name: "Google Antigravity (ACP)",
      async login(callbacks: {
        signal?: AbortSignal;
        onAuth: (info: { url: string; instructions?: string }) => void;
        onProgress?: (message?: string) => void;
        onPrompt: (prompt: { message: string; placeholder?: string; secret?: boolean }) => Promise<string>;
      }) {
        if (managedUpdateActive) throw new Error("Antigravity ACP runtime update is in progress. Retry when it finishes.");
        await prepareRuntime();
        // Always offer a fresh Google sign-in; without this a new server
        // process silently reuses the saved login and keeps the old account.
        let loginAccountId = currentAccountId;
        if (!loginAccountId) {
          try { loginAccountId = accountStore.selectAccount(); } catch { loginAccountId = undefined; }
        }
        const loginAttempt = await auth.beginFreshGoogleLogin(loginAccountId);
        try {
          const lease = await acquireRuntimeChecked();
          try {
            const result = await lease.value.provider.auth.oauth.login({
              signal: callbacks.signal,
              accountId: loginAccountId,
              tried: new Set<string>(),
              notify(event: { message?: string; links?: Array<{ url: string }> }) {
                if (event.links?.length) {
                  for (const link of event.links) callbacks.onAuth({ url: link.url, instructions: event.message });
                } else callbacks.onProgress?.(event.message);
              },
              prompt: (request: { message: string; placeholder?: string; secret?: boolean }) =>
                callbacks.onPrompt({
                  message: request.message,
                  placeholder: request.placeholder,
                  ...(request.secret ? { secret: true } : {}),
                }),
            });
            noteLoginSucceeded(loginAttempt);
            await syncOmpModelWhitelist();
            // Record the signed-in account on the marker credential so OMP's
            // account list can label it; the email is identity data, not a secret.
            const home = loginAccountId && loginAccountId !== "primary"
              ? accountStore.homeOf(loginAccountId)
              : accountStore.primaryProfileHome();
            const email = await antigravityAccountEmail(undefined, home);
            return { ...result, accountId: loginAccountId ?? "primary", ...(email ? { email } : {}) };
          } finally {
            lease.release();
          }
        } catch (error) {
          auth.cancelFreshGoogleLogin(loginAttempt);
          throw error;
        }
      },
      refreshToken: async (credentials: unknown) => {
        if (managedUpdateActive) throw new Error("Antigravity ACP runtime update is in progress. Retry when it finishes.");
        // A refresh can be the first thing that needs a connection, and
        // every spawn uses the resolved launch plan.
        await prepareRuntime();
        const lease = await acquireRuntimeChecked();
        try {
          return await lease.value.provider.auth.oauth.refresh(credentials);
        } finally {
          lease.release();
        }
      },
      getApiKey: (credentials?: unknown) => {
        const accountId: unknown = credentials && typeof credentials === "object"
          ? Reflect.get(credentials, "accountId")
          : undefined;
        const normalized = typeof accountId === "string" ? accountId.trim() : "";
        return normalized ? accountAuthMarker(normalized) : MANAGED_AUTH_MARKER;
      },
    },
  };

  async function syncOmpModelWhitelist(): Promise<void> {
    try {
      await ensureProviderModelsEnabledInDir(path.dirname(stateDir));
    } catch (error) {
      console.warn("[antigravity-acp] Unable to update OMP enabledModels:", error instanceof Error ? error.message : String(error));
    }
  }

  let startupRefresh: Promise<void> | undefined;
  let startupGeneration = 0;
  function refreshModelsOnStartup() {
    if (startupRefresh) return startupRefresh;
    if (catalogStore.cachedCatalogIsFresh(STARTUP_REFRESH_MAX_CACHE_AGE_MS)) return Promise.resolve();
    const generation = startupGeneration;
    // Best effort: a missing login or ACP startup failure must not break the
    // session. Clear the memoized attempt on failure so the next session start
    // can retry instead of staying stale for the whole process.
    let tracked: Promise<void>;
    const pending = catalogStore.refresh(contextSettings)
      .then(models => {
        if (generation !== startupGeneration) return;
        initialModels = models;
        registerAllHostProviders();
        if (models.length > 0) void syncOmpModelWhitelist();
      });
    tracked = pending.catch(() => {
      if (generation === startupGeneration && startupRefresh === tracked) startupRefresh = undefined;
    });
    startupRefresh = tracked;
    return tracked;
  }

  const engine: AdapterEngine = {
    activeHosts, disposed: false, lifecycle, runtimes, routing, cleanup, sessionStore, auth,
    noteLoginSucceeded, syncFollowedPermissions,
    commandDeps, permissionTool, notifyAcpCompactions, isAntigravitySelection, refreshModelsOnStartup,
    requestWarmup, warmupEpoch: () => warmupEpoch, invalidateWarmup, stopWarmup, closePool,
    providerConfig: () => ({
      ...provider,
      credentials: accountCredentialSource,
      models: withRoleModels(initialModels),
      apiKey: auth.apiKeyFallback ? MARKER : undefined,
    }),
    async evict() {
      if (engine.disposed) return closeRoleTurns();
      engine.disposed = true;
      stopObservingSessionStore();
      lifecycle.clearAllServerManagedMarks();
      if (sharedEngines.get(stateDir) === engine) sharedEngines.delete(stateDir);
      await Promise.allSettled([closeRoleTurns(), stopQuotaProbe()]);
    },
  };
  const stopObservingSessionStore = registerSessionStoreMutationObserver(stateDir, {
    onRemoved: id => lifecycle.clearServerManagedMark(id),
    onCleared: () => lifecycle.clearAllServerManagedMarks(),
  });
  return engine;
}
