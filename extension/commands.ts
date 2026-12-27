import { describeCredentialStorage, usableApiKey } from "./runtime.mjs";
import { saveAdapterPermissionMode, updateAdapterConfig, type AdapterPermissionMode } from "./adapter-config.ts";
import { antigravityAccountEmail, authReady, formatLogoutSummary, inspectAcpAuth, keychain, legacyGlobalLoginDetected, ompCredentialSummary, type CommandAuthCoordinator, type OmpCommandContext } from "./auth-sync.ts";
import { AccountStore, DEFAULT_COOLDOWN_MS, DEFAULT_SELECTOR_STRATEGY, isSafeAccountId, normalizeAccountId } from "./account-store.ts";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ensureAccountHome, inspectStoreAccount, withAccountEnv } from "./account-env.ts";
import { clearAntigravityAccountCredentials } from "./runtime/acp/antigravity.ts";
import { FORCE_FILE_STORAGE_ENV } from "./runtime/acp/credential-storage.ts";
import { parseNativeToolMode, type NativeToolMode } from "./tool-routing.ts";
import { saveToolPolicy, type ToolPolicy } from "./tool-policy.ts";
import { DEFAULT_MAX_COLD_HISTORY_SEED_STEPS, DEFAULT_USAGE_MODE, updateContextSettings, resolveContextOptions, resolveEffectiveMaxColdSeedSteps, saveContextSettings, type ContextSettings } from "./context-settings.ts";
import { ensureProviderModelsEnabled, ensureProviderModelsEnabledInDir, PROVIDER_MODEL_SELECTOR, resolveOmpConfigPath } from "./omp-model-whitelist.ts";
import { errorMessageOf } from "./fs-atomic.ts";
import type { CatalogStore, ConfiguredCatalogModel } from "./catalog-store.ts";
import type { SessionCleanup, CleanupMode } from "./session-cleanup.ts";
import type { TierConnection } from "./tier-connection.ts";
import type { AssistantMessageEvent, Context, TranscriptContext } from "@earendil-works/pi-ai";
import type { PermissionMode } from "./runtime/config.ts";
import type { AntigravityModel } from "./runtime/models.ts";
import type { OmpStreamOptions } from "./runtime/runtime.ts";
import type { RuntimeLaunchPlan, RuntimeLaunchSource } from "./runtime/launch.ts";
import type { SharedDaemonStatus } from "./runtime/acp/shared-daemon-protocol.ts";
import type { RuntimeSetupStatus } from "./runtime/managed.ts";
import type { DiagnosticsStatus } from "./diagnostics.ts";

export interface ManagedUpdateCommandResult {
  mode: "check" | "update";
  channel: RuntimeLaunchSource | "user-bin" | "path" | "missing";
  installedVersion?: string;
  approvedVersion?: string;
  latestVersion?: string;
  updateAvailable?: boolean;
  approvalPending?: boolean;
  changed?: boolean;
  message: string;
}

export interface RuntimeSnapshotProcess {
  mcpHttp: boolean;
  omittedTools: ToolAuditSummary["omitted"];
  key?: string;
  modelId?: string;
  agentVersion?: string;
  alive?: boolean;
  ignoredStdoutNoiseLines?: number;
  [key: string]: unknown;
}

export interface RuntimeSnapshotView {
  bindings: number;
  permissionMode: string;
  metrics: {
    totals?: Partial<Record<"turns" | "input" | "output" | "reasoning" | "cacheRead" | "cacheWrite", number>>;
    latestQuota?: { remaining?: number; limit?: number; resetAt?: string; tier?: string; model?: string };
  };
  processes: RuntimeSnapshotProcess[];
}

export interface RuntimeBundleView {
  runtime: {
    snapshot: () => Promise<RuntimeSnapshotView>;
    setPermissionMode: (mode: PermissionMode) => Promise<void>;
    logout: (options?: { clearSharedState?: boolean }) => Promise<void>;
    setCurrentAccount?: (accountId: string | undefined) => void;
    currentAccount?: () => string | undefined;
    closeAccount?: (accountId: string) => Promise<void>;
    close: () => Promise<void>;
    getPermission: (requestId: string) => { id: string; title: string; options: Array<{ id?: string; label: string }> } | undefined;
  };
  provider: {
    auth: {
      oauth: {
        login: (callbacks: {
          signal?: AbortSignal;
          accountId?: string;
          tried?: ReadonlySet<string>;
          notify: (event: { message?: string; links?: Array<{ url: string }> }) => void;
          prompt: (request: { message: string; placeholder?: string; secret?: boolean }) => Promise<string>;
        }) => Promise<Record<string, unknown>>;
        refresh: (credentials: unknown) => Promise<unknown>;
      };
    };
    streamSimple(model: AntigravityModel, context: Context | TranscriptContext, options?: OmpStreamOptions): AsyncIterable<AssistantMessageEvent>;
  };
  isBusy: () => boolean;
}

export interface ToolAuditSummary {
  offered: string[];
  available: string[];
  omitted: Array<{ name: string; reason: string }>;
}

export interface CommandControllerDeps {
  configPath: string;
  contextPath: string;
  toolPolicyPath: string;
  // OMP's agent directory. Refresh resolves the config file at use time so a
  // config created after startup is still found.
  ompAgentDir?: string;
  cleanup: SessionCleanup;
  connections: Set<TierConnection>;
  auth: CommandAuthCoordinator;
  catalog: CatalogStore;
  prepareRuntime: () => Promise<void>;
  authRuntimeSource?: () => Promise<RuntimeLaunchSource>;
  getContextSettings: () => ContextSettings;
  setContextSettings: (next: ContextSettings) => void;
  getToolPolicy: () => ToolPolicy;
  setToolPolicy: (next: ToolPolicy) => void;
  setPermissionModeState: (mode: string) => void;
  getRuntimeForSession: (sessionId?: string) => RuntimeBundleView;
  acquireRuntimeForSession?: (sessionId?: string) => { value: RuntimeBundleView; release: () => void };
  acquireRuntimeForSessionAsync?: (sessionId?: string) => Promise<{ value: RuntimeBundleView; release: () => void }>;
  peekRuntimeForSession: (sessionId?: string) => RuntimeBundleView | undefined;
  getSavedSessionCount: () => number;
  resolveSessionId?: (sessionId: string) => string;
  getPermissionMode: () => string;
  peekPermissionMode?: () => string;
  getPermissionPreference?: () => string;
  syncFollowedPermissions?: (cwd?: string) => Promise<void> | void;
  getAllRuntimes: () => RuntimeBundleView[];
  closeAllRuntimes: () => Promise<void>;
  isSharedDaemonEnabled?: () => boolean;
  setSharedDaemon?: (enabled: boolean) => Promise<void> | void;
  getSharedDaemonConfigured?: () => boolean;
  inspectSharedDaemons?: () => Promise<SharedDaemonStatus[]>;
  accountStore?: AccountStore;
  setCurrentAccount?: (accountId: string | undefined) => void;
  getCurrentAccount?: () => string | undefined;
  closeAccountProcesses?: (accountId: string) => Promise<void>;
  updateManagedRuntime?: (options: { checkOnly: boolean; onProgress: (message: string) => void }) => Promise<ManagedUpdateCommandResult>;
  inspectLaunchPlan?: () => Promise<RuntimeLaunchPlan | undefined>;
  getRuntimeSetup?: () => RuntimeSetupStatus | undefined;
  getRuntimeSourcePreference?: () => string;
  getLastToolAudit?: () => ToolAuditSummary | undefined;
  getDiagnosticsStatus?: () => DiagnosticsStatus | undefined;
  isWarmupEnabled?: () => boolean;
  onModelsUpdated: (models: ConfiguredCatalogModel[]) => void;
}

// OMP's TUI forwards an extension command's getArgumentCompletions into its
// slash-command autocomplete (same wiring the built-in autoresearch command
// uses). Items replace the argument text after "/antigravity-acp ", so values
// carry a trailing space to keep chained completion flowing.
export interface AntigravityCompletionItem {
  value: string;
  label: string;
  description: string;
  hint?: string;
}

export interface AntigravityCompletionDeps {
  catalog: { currentModels: ReadonlyArray<{ id: string }> };
}

interface SubcommandSpec {
  name: string;
  description: string;
  usage?: string;
  values?: Array<[label: string, description: string]>;
}

const CONTEXT_SETTING_KEYS: Array<[label: string, description: string]> = [
  ["contextWindow", "Total context window in tokens"],
  ["maxTokens", "Maximum output tokens"],
  ["inputTokenBudget", "Maximum input tokens per request"],
  ["reserveTokens", "Tokens reserved for replies"],
  ["maxTransferBytes", "Context transfer byte budget"],
  ["maxImageBytes", "Per-image byte budget"],
  ["maxColdSeedSteps", "Maximum hidden history seed steps when rebuilding a cold ACP session"],
];

const LOGOUT_SCOPE_HINT = "/antigravity-acp logout clears adapter-owned isolated profiles and sessions; --global also clears the legacy global agy keychain, keyring and CLI token.";
const LEGACY_LOGIN_HINT = "present · run /login to move it into the isolated profile or /antigravity-acp logout --global to remove it";

const SUBCOMMANDS: SubcommandSpec[] = [
  { name: "status", description: "Runtime, permissions and usage report (default)" },
  { name: "account", description: "Signed-in Google account and credential state" },
  { name: "accounts", description: "List registered Antigravity accounts and rotation status" },
  { name: "login", description: "Start a fresh Antigravity Google authorization" },
  { name: "add", description: "Sign in and add an Antigravity account", usage: "[account-id]" },
  { name: "use", description: "Switch the active Antigravity account", usage: "<account-id>" },
  {
    name: "logout",
    description: "Clear adapter-owned profiles, saved sessions and the OMP marker",
    usage: "[account-id|--global]",
    values: [["--global", "Also clear the legacy global agy keychain, keyring and CLI token"]],
  },
  {
    name: "usage",
    description: "Usage accounting and connection state",
    usage: "[auto|off]",
    values: [["auto", "Query usage after each reply"], ["off", "Skip supplemental usage queries"]],
  },
  {
    name: "context",
    description: "Context window and transfer settings",
    usage: "[set default|MODEL KEY NUMBER]",
    values: [["set", "Override one setting for default or a model"]],
  },
  {
    name: "cleanup",
    description: "Collect saved ACP sessions now",
    usage: "[off|conservative|timeout|balanced [DAYS]] | budget MAX_SESSIONS MAX_MIB",
    values: [
      ["off", "Keep every saved session"],
      ["conservative", "Remove idle sessions (default)"],
      ["timeout", "Remove sessions idle for DAYS"],
      ["balanced", "Timeout cleanup plus budget enforcement"],
      ["budget", "Cap MAX_SESSIONS and MAX_MIB"],
    ],
  },
  {
    name: "native-tools",
    description: "Native ACP tool exposure",
    usage: "disabled|prefer|search",
    values: [
      ["disabled", "Disable ACP-native tools for strict OMP-tool sessions (default)"],
      ["prefer", "Let OMP tools shadow ACP natives"],
      ["search", "Keep only ACP-native web search; other tools stay on OMP"],
    ],
  },
  {
    name: "shared-daemon",
    description: "Toggle shared ACP daemon for concurrent OMP sessions",
    usage: "on|off",
    values: [["on", "Share the daemon with concurrent OMP sessions"], ["off", "Use local ACP runtimes"]],
  },
  {
    name: "permissions",
    description: "Requested ACP permission mode",
    usage: "default|auto-edit|yolo|follow",
    values: [
      ["follow", "Follow OMP tools.approvalMode"],
      ["default", "Confirm edits and commands"],
      ["auto-edit", "Auto-accept edits"],
      ["yolo", "Auto-accept everything"],
    ],
  },
  { name: "refresh", description: "Discover and cache advertised models" },
  {
    name: "update",
    description: "Check or update/repair the managed runtime",
    usage: "[check]",
    values: [["check", "Check for a newer managed runtime without installing"]],
  },
  { name: "doctor", description: "Read-only diagnostic check of runtime, auth, tools and config" },
];
const USAGE_ERROR = `Usage: /antigravity-acp [${SUBCOMMANDS.map(spec => spec.name).join("|")}]`;

function completeValues(typed: string, values: Array<[label: string, description: string]>,
  valueOf: (label: string) => string): AntigravityCompletionItem[] | null {
  const prefix = typed.toLowerCase();
  const matched = values.filter(([label]) => label.toLowerCase().startsWith(prefix));
  return matched.length ? matched.map(([label, description]) => ({ value: valueOf(label), label, description })) : null;
}

export function createAntigravityArgumentCompletions(deps: AntigravityCompletionDeps) {
  return function getArgumentCompletions(args: string): AntigravityCompletionItem[] | null {
    const firstSpace = args.indexOf(" ");
    if (firstSpace === -1) {
      const typed = args.toLowerCase();
      const matched = SUBCOMMANDS.filter(spec => spec.name.startsWith(typed));
      return matched.length ? matched.map(spec => ({
        value: `${spec.name} `,
        label: spec.name,
        description: spec.description,
        hint: spec.usage ? `${spec.name.slice(typed.length)} ${spec.usage}` : undefined,
      })) : null;
    }
    const name = args.slice(0, firstSpace).toLowerCase();
    const spec = SUBCOMMANDS.find(entry => entry.name === name);
    const rest = args.slice(firstSpace + 1);
    if (!spec?.values) return null;
    if (spec.name === "context") {
      const restSpace = rest.indexOf(" ");
      if (restSpace === -1) return completeValues(rest, spec.values, label => `context ${label} `);
      if (rest.slice(0, restSpace).toLowerCase() !== "set") return null;
      const target = rest.slice(restSpace + 1);
      const targetSpace = target.indexOf(" ");
      if (targetSpace === -1) {
        const targets: Array<[label: string, description: string]> = [
          ["default", "Applied to every model"],
          ...deps.catalog.currentModels.map(model => [model.id, "Per-model override"] as [string, string]),
        ];
        return completeValues(target, targets, label => `context set ${label} `);
      }
      const targetName = target.slice(0, targetSpace);
      const settingKey = target.slice(targetSpace + 1);
      if (settingKey.includes(" ")) return null;
      const keys = [...CONTEXT_SETTING_KEYS];
      if (targetName === "default") keys.push(["usageMode", "auto or off"]);
      return completeValues(settingKey, keys, label => `context set ${targetName} ${label} `);
    }
    return completeValues(rest, spec.values, label => `${spec.name} ${label} `);
  };
}

type DisplayField = readonly [label: string, value: string | number | undefined];

function section(title: string, fields: DisplayField[]): string {
  const visible = fields.filter((field): field is readonly [string, string | number] => field[1] !== undefined);
  const width = Math.max(0, ...visible.map(([label]) => label.length));
  return [title, ...visible.map(([label, value]) =>
    `  ${`${label}:`.padEnd(width + 1)} ${typeof value === "number" ? formatNumber(value) : value}`)].join("\n");
}

function formatNumber(value: number): string {
  return value.toLocaleString("en-US", { maximumFractionDigits: 3 });
}

function formatBytes(value: number): string {
  if (value === 0) return "0 B";
  const units = ["B", "KiB", "MiB", "GiB"];
  const exponent = Math.min(Math.floor(Math.log(value) / Math.log(1024)), units.length - 1);
  return `${formatNumber(value / 1024 ** exponent)} ${units[exponent]}`;
}

function formatDays(value: number): string {
  return `${formatNumber(value)} ${value === 1 ? "day" : "days"}`;
}

function formatSteps(value: number): string {
  return `${formatNumber(value)} ${value === 1 ? "step" : "steps"}`;
}

function formatContextValue(key: string, value: number | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (key === "maxColdSeedSteps") return formatSteps(value);
  return key.endsWith("Bytes") ? formatBytes(value) : `${formatNumber(value)} tokens`;
}

function formatEffectiveColdSeedSteps(configured = DEFAULT_MAX_COLD_HISTORY_SEED_STEPS): string {
  const effective = formatSteps(resolveEffectiveMaxColdSeedSteps(configured));
  return process.env.OMP_ACP_MAX_COLD_SEED_STEPS === undefined ? effective
    : `${effective} (env OMP_ACP_MAX_COLD_SEED_STEPS; configured: ${formatSteps(configured)})`;
}

function formatUsageRecord(metrics: RuntimeSnapshotView["metrics"]): string | undefined {
  const totals = metrics.totals;
  if (!totals) return undefined;
  const parts = (["turns", "input", "output", "reasoning", "cacheRead", "cacheWrite"] as const)
    .filter(key => (totals[key] ?? 0) > 0)
    .map(key => `${formatNumber(totals[key]!)} ${key === "cacheRead" ? "cache read" : key === "cacheWrite" ? "cache write" : key}`);
  return parts.length ? parts.join(" · ") : "no completed turns";
}

function formatLatestQuota(quota: NonNullable<RuntimeSnapshotView["metrics"]["latestQuota"]>): string | undefined {
  const parts = [
    quota.tier,
    quota.model,
    quota.remaining !== undefined || quota.limit !== undefined
      ? `${quota.remaining === undefined ? "unknown" : formatNumber(quota.remaining)}${quota.limit === undefined ? "" : ` / ${formatNumber(quota.limit)}`} remaining`
      : undefined,
    quota.resetAt ? `reset ${quota.resetAt}` : undefined,
  ].filter((part): part is string => Boolean(part));
  return parts.length ? parts.join(" · ") : undefined;
}

interface CleanupStatusView {
  mode: CleanupMode;
  idleDays: number;
  maxSessions?: number;
  maxBytes?: number;
  orphanGraceDays?: number;
  recoveryDays?: number;
  owned: number;
  active: number;
  mapped: number;
  unmapped: number;
  ownedBytes: number;
  reclaimedBytes: number;
  retainedForRecovery: number;
  deferred: number;
  pendingLifecycleUpdates: number;
  failures: number;
  warning?: string;
  scope: string;
}

function formatCleanup(status: CleanupStatusView, removed: number): string {
  const fields: DisplayField[] = [
    ["Mode", status.mode],
    ["Idle retention", status.idleDays === undefined ? undefined : formatDays(status.idleDays)],
    ["Orphan retention", status.orphanGraceDays === undefined ? undefined : formatDays(status.orphanGraceDays)],
    ["Recovery", status.recoveryDays === undefined ? undefined : formatDays(status.recoveryDays)],
    ["Session budget", status.maxSessions === undefined ? undefined : status.maxSessions === 0 ? "disabled" : status.maxSessions],
    ["Byte budget", status.maxBytes === undefined ? undefined : status.maxBytes === 0 ? "disabled" : formatBytes(status.maxBytes)],
    ["Owned sessions", status.owned || undefined],
    ["Active sessions", status.active || undefined],
    ["Mapped sessions", status.mapped || undefined],
    ["Unmapped sessions", status.unmapped || undefined],
    ["Stored data", status.ownedBytes ? formatBytes(status.ownedBytes) : undefined],
    ["Removed this run", removed],
    ["Reclaimed", status.reclaimedBytes ? formatBytes(status.reclaimedBytes) : undefined],
    ["Retained for recovery", status.retainedForRecovery || undefined],
    ["Deferred", status.deferred || undefined],
    ["Pending updates", status.pendingLifecycleUpdates || undefined],
    ["Failures", status.failures || undefined],
    ["Warning", status.warning],
    ["Scope", status.scope],
    ["Risk", "Active sessions are protected. Timeout cleanup loses ACP-only state; OMP history is retained."],
  ];
  return section("ACP session cleanup", fields);
}

async function resolveOmpApiKey(ctx: OmpCommandContext | undefined, sessionId?: string): Promise<string | undefined> {
  try {
    return usableApiKey(await ctx?.modelRegistry?.authStorage?.getApiKey?.("antigravity-acp-provider", sessionId));
  } catch {
    return undefined;
  }
}

export function createAntigravityCommandHandler(deps: CommandControllerDeps) {
  const sessionIdOf = (ctx: OmpCommandContext | undefined): string | undefined => {
    const raw = ctx?.sessionManager?.getSessionId?.();
    return raw && deps.resolveSessionId ? deps.resolveSessionId(raw) : raw;
  };

  async function closeAccountProcesses(accountId: string): Promise<void> {
    if (deps.closeAccountProcesses) {
      await deps.closeAccountProcesses(accountId);
      return;
    }
    for (const bundle of deps.getAllRuntimes()) await bundle.runtime.closeAccount?.(accountId);
  }

  function profileEnvFor(home: string): NodeJS.ProcessEnv {
    const store = deps.accountStore;
    return store && home === store.primaryProfileHome() ? store.primaryProfileEnv() : withAccountEnv(process.env, home);
  }

  async function inspectProfileAuth(home?: string) {
    const store = deps.accountStore;
    // Hosts without the isolated profile store fall back to legacy global
    // diagnostics, which may include the platform keyring entry.
    if (!store) return inspectAcpAuth();
    const target = home ?? store.primaryProfileHome();
    return inspectAcpAuth(path.join(target, "antigravity-acp"), profileEnvFor(target), { includeKeyring: false });
  }

  async function profileAuthReady(home?: string): Promise<boolean> {
    const store = deps.accountStore;
    if (!store) return authReady(deps.authRuntimeSource);
    const target = home ?? store.primaryProfileHome();
    return authReady(deps.authRuntimeSource, { primaryHome: target, env: profileEnvFor(target) });
  }

  async function profileAccountEmail(source?: "cli" | "managed", home?: string): Promise<string | undefined> {
    const store = deps.accountStore;
    if (!store) return antigravityAccountEmail(source);
    return antigravityAccountEmail(source, home ?? store.primaryProfileHome());
  }

  async function anyProfileReady(ompApiKey?: string): Promise<boolean> {
    if (ompApiKey) return true;
    if (await profileAuthReady()) return true;
    const store = deps.accountStore;
    if (!store) return false;
    return store.list().some(account => {
      const status = store.healthOf(account.id).status;
      return status === "oauth-refreshable" || status === "gcp-adc";
    });
  }

  async function legacyLoginHint(): Promise<string | undefined> {
    try {
      return (await legacyGlobalLoginDetected(deps.accountStore))
        ? LEGACY_LOGIN_HINT
        : undefined;
    } catch {
      return undefined;
    }
  }

  function credentialStorageDescription(): string {
    const store = deps.accountStore;
    return store
      ? `secure file (isolated profile; ${FORCE_FILE_STORAGE_ENV}=1)`
      : describeCredentialStorage();
  }

  return async function handleCommand(args: string, ctx: OmpCommandContext): Promise<void> {
    deps.auth.watchOmpCredentials(ctx);
    const parts = args.trim().split(/\s+/);
    const [command, value] = parts;
    if (command === "cleanup") {
      if (value === "budget") {
        if (parts.length !== 4) throw new Error("Usage: /antigravity-acp cleanup budget MAX_SESSIONS MAX_MIB (0 disables a limit)");
        const maxSessions = Number(parts[2]);
        const maxMiB = Number(parts[3]);
        const maxBytes = Math.round(maxMiB * 1024 * 1024);
        if (!Number.isSafeInteger(maxSessions) || maxSessions < 0 || !Number.isFinite(maxMiB) || maxMiB < 0 ||
          !Number.isSafeInteger(maxBytes) || maxBytes < 0) {
          throw new Error("Usage: /antigravity-acp cleanup budget MAX_SESSIONS MAX_MIB (0 disables a limit)");
        }
        deps.cleanup.budget(maxSessions, maxBytes);
      } else
      if (value) {
        if (!["off", "conservative", "timeout", "balanced"].includes(value) || parts.length > 3 || (parts[2] !== undefined && !["timeout", "balanced"].includes(value))) {
          throw new Error("Usage: /antigravity-acp cleanup [off|conservative|timeout|balanced [DAYS]]");
        }
        deps.cleanup.configure(value as CleanupMode, parts[2] === undefined ? undefined : Number(parts[2]));
      }
      deps.cleanup.start();
      const removed = await deps.cleanup.collect();
      ctx.ui.notify(formatCleanup(deps.cleanup.status(), removed), "info");
      return;
    }

    if (command === "context") {
      const currentSettings = deps.getContextSettings();
      if (value === "set") {
        const [, , target, key, raw] = parts;
        if (parts.length !== 5 || !target || !key || raw === undefined) {
          throw new Error("Usage: /antigravity-acp context set default|MODEL KEY NUMBER");
        }
        const next = updateContextSettings(currentSettings, target, key, key === "usageMode" ? raw : Number(raw));
        for (const model of deps.catalog.currentModels) resolveContextOptions(model, next);
        saveContextSettings(deps.contextPath, next);
        if (key === "usageMode") updateAdapterConfig(deps.configPath, { usageMode: raw as "auto" | "off" });
        deps.setContextSettings(next);
        if (key === "usageMode") {
          for (const connection of deps.connections) connection.configureUsage(raw as "auto" | "off");
        }
        deps.onModelsUpdated(deps.catalog.reconfigure(next));
        ctx.ui.notify("ACP context settings saved. Restart OMP or reselect the model to refresh its displayed limits.", "info");
      } else if (value) {
        throw new Error("Usage: /antigravity-acp context [set default|MODEL KEY NUMBER]");
      } else {
        const sections: string[] = [];
        const shared = Object.entries(currentSettings.defaults).map(([key, value]) =>
          [key, formatContextValue(key, value)] as DisplayField).filter(field => field[1] !== undefined);
        sections.push(shared.length ? section("Shared defaults", shared)
          : "Shared defaults\n  Catalog values; no saved overrides.");
        for (const model of deps.catalog.currentModels) {
          const effective = resolveContextOptions(model, currentSettings);
          const overrides = Object.entries(currentSettings.models[model.id] ?? {}).map(([key, value]) =>
            `${key}=${formatContextValue(key, value)}`).join(", ");
          sections.push(section(model.id, [
            ["Context window", formatContextValue("contextWindow", effective.contextWindow)],
            ["Output limit", formatContextValue("maxTokens", effective.maxTokens)],
            ["Reply reserve", formatContextValue("reserveTokens", effective.reserveTokens)],
            ["Input budget", formatContextValue("inputTokenBudget", effective.inputTokenBudget)],
            ["Transfer limit", formatContextValue("maxTransferBytes", effective.maxTransferBytes)],
            ["Image limit", formatContextValue("maxImageBytes", effective.maxImageBytes)],
            ["Cold rebuild seed limit", formatEffectiveColdSeedSteps(effective.maxColdSeedSteps)],
            ["Overrides", overrides || undefined],
          ]));
        }
        if (!deps.catalog.currentModels.length) {
          sections.push(section("Effective shared limits", [
            ["Cold rebuild seed limit", formatEffectiveColdSeedSteps(currentSettings.defaults.maxColdSeedSteps)],
          ]), "Models\n  None cached; run /antigravity-acp refresh.");
        }
        ctx.ui.notify(["ACP context settings", ...sections].join("\n\n"), "info");
      }
      return;
    }

    if (command === "usage" && value) {
      if (parts.length !== 2 || (value !== "auto" && value !== "off")) throw new Error("Usage: /antigravity-acp usage [auto|off]");
      const next = updateContextSettings(deps.getContextSettings(), "default", "usageMode", value);
      saveContextSettings(deps.contextPath, next);
      updateAdapterConfig(deps.configPath, { usageMode: value });
      deps.setContextSettings(next);
      for (const connection of deps.connections) connection.configureUsage(value);
      ctx.ui.notify(`Supplemental ACP usage queries: ${value}${process.env.OMP_ACP_USAGE === "off" ? " (environment override keeps queries off)" : ""}. Context occupancy updates remain enabled.`, "info");
      return;
    }

    if (command === "native-tools") {
      if (parts.length !== 2) throw new Error("Usage: /antigravity-acp native-tools disabled|prefer|search");
      const mode: NativeToolMode = parseNativeToolMode(value);
      const next = { ...deps.getToolPolicy(), nativeTools: mode };
      saveToolPolicy(deps.toolPolicyPath, next);
      updateAdapterConfig(deps.configPath, { nativeTools: mode });
      deps.setToolPolicy(next);
      await deps.closeAllRuntimes();
      ctx.ui.notify(`Native tools: ${mode}. ACP connections will be recreated on the next request with the new policy.`, "info");
      return;
    }

    if (command === "shared-daemon") {
      if (!value || !["on", "off"].includes(value) || parts.length > 2) {
        throw new Error("Usage: /antigravity-acp shared-daemon on|off");
      }
      const enabled = value === "on";
      updateAdapterConfig(deps.configPath, { sharedDaemon: enabled });
      await deps.setSharedDaemon?.(enabled);
      const effective = deps.isSharedDaemonEnabled?.() ?? enabled;
      ctx.ui.notify(section("ACP shared daemon", [
        ["Configured", enabled ? "on" : "off"],
        ["Effective", effective ? "on" : "off"],
        ["Override", effective !== enabled ? "OMP_ACP_SHARED_DAEMON overrides the configured setting." : undefined],
        ["Local runtimes", "Closed so subsequent turns use the effective setting above."],
        ["Other OMP processes", enabled ? undefined : "Their existing daemons are left running until idle or logout."],
      ]), "info");
      return;
    }

    if (command === "login" || command === "add") {
      if (parts.length > 2) throw new Error("Usage: /antigravity-acp login|add [account-id]");
      const requestedId = value ? normalizeAccountId(value) : undefined;
      if (value && (!requestedId || !isSafeAccountId(value))) throw new Error("Usage: /antigravity-acp login|add [account-id]");
      const previousAccountId = deps.getCurrentAccount?.();
      await deps.prepareRuntime();
      const store = deps.accountStore;
      const pendingAccountId = requestedId ?? (command === "add"
        ? "account-" + randomUUID().slice(0, 8)
        : deps.getCurrentAccount?.() ?? store?.selectAccount());
      const pendingAccountExisted = Boolean(store && pendingAccountId && store.get(pendingAccountId));
      const pendingHome = store && pendingAccountId ? store.homeOf(pendingAccountId) : undefined;
      const pendingHomeExisted = pendingHome ? fs.existsSync(pendingHome) : false;
      if (store && pendingAccountId) {
        ensureAccountHome(store, pendingAccountId);
      }
      let loginAttempt: Awaited<ReturnType<typeof deps.auth.beginFreshGoogleLogin>> | undefined;
      let loginLease: ReturnType<NonNullable<typeof deps.acquireRuntimeForSession>> | undefined;
      let loggedInHome: string | undefined;
      try {
        loginAttempt = await deps.auth.beginFreshGoogleLogin(pendingAccountId, new Set());
        await deps.syncFollowedPermissions?.();
        // Direct Antigravity Google login through the command UI. OMP's /login
        // runs the same flow and additionally stores the provider marker.
        const lease = deps.acquireRuntimeForSessionAsync
          ? await deps.acquireRuntimeForSessionAsync()
          : deps.acquireRuntimeForSession
            ? deps.acquireRuntimeForSession()
            : { value: deps.getRuntimeForSession(), release: () => {} };
        loginLease = lease;
        try {
          await lease.value.provider.auth.oauth.login({
            signal: undefined,
            accountId: pendingAccountId,
            tried: new Set<string>(),
            notify(event) {
              const link = event.links?.[0];
              if (link) ctx.ui.notify(`${event.message ?? "Open this URL to authorize:"}\n${link.url}`, "info");
              else if (event.message) ctx.ui.notify(event.message, "info");
            },
            prompt: async (request) => {
              const answer = await ctx.ui.input?.(request.message, request.placeholder, request.secret ? { secret: true } : undefined);
              if (!answer?.trim()) throw new Error("Antigravity OAuth login cancelled");
              return answer;
            },
          });
          if (store && pendingAccountId) {
            const home = store.homeOf(pendingAccountId);
            const registered = store.registerFromHome(home, pendingAccountId);
            if (registered) { deps.setCurrentAccount?.(registered.id); lease.value.runtime.setCurrentAccount?.(registered.id); }
            if (pendingHome && !pendingAccountExisted && !pendingHomeExisted && registered?.id !== pendingAccountId) {
              try { fs.rmSync(pendingHome, { recursive: true, force: true }); } catch {}
            }
            loggedInHome = registered ? store.homeOf(registered.id) : home;
          } else if (store) {
            loggedInHome = store.primaryProfileHome();
          }
        } finally {
          lease.release();
        }
        deps.auth.noteLoginSucceeded(loginAttempt);
      } catch (error) {
        if (loginAttempt) deps.auth.cancelFreshGoogleLogin(loginAttempt);
        if (store && pendingAccountId) {
          if (!pendingAccountExisted) {
            try { store.remove(pendingAccountId); } catch {}
            if (pendingHome && !pendingHomeExisted) {
              try { fs.rmSync(pendingHome, { recursive: true, force: true }); } catch {}
            }
          }
          if (deps.getCurrentAccount?.() === pendingAccountId) deps.setCurrentAccount?.(previousAccountId);
          try {
            if (loginLease?.value.runtime.currentAccount?.() === pendingAccountId) loginLease.value.runtime.setCurrentAccount?.(previousAccountId);
          } catch {}
        }
        throw error;
      }
      if (deps.ompAgentDir) {
        try { await ensureProviderModelsEnabledInDir(deps.ompAgentDir); } catch { /* best effort */ }
      }
      const auth = await inspectProfileAuth(loggedInHome);
      const email = await profileAccountEmail(undefined, loggedInHome);
      ctx.ui.notify(`Antigravity Google login finished${email ? ` as ${email}` : ""} — fresh sign-in; ACP auth: ${auth.status}${auth.authType ? ` (${auth.authType})` : ""}.`, "info");
      return;
    }

    if (command === "logout") {
      if (parts.length > 2) throw new Error("Usage: /antigravity-acp logout [account-id|--global]");
      const store = deps.accountStore;
      const accounts = store?.list() ?? [];
      if (value === "--global") {
        const { keychainRemoved, keyringRemoved, ompMarker } = await deps.auth.performCommandLogout(ctx, { global: true });
        ctx.ui.notify(formatLogoutSummary({ keychainRemoved, keyringRemoved, ompMarker }), "info");
        return;
      }
      if (!value && store && accounts.length > 1) throw new Error("Usage: /antigravity-acp logout [account-id|--global] (multiple accounts registered)");
      const targetId = value ? normalizeAccountId(value) : undefined;
      if (value && (!targetId || !store?.get(targetId))) throw new Error("Usage: /antigravity-acp logout [account-id|--global] (unknown account: " + (value ?? "") + ")");
      const implicitTarget = !value && store && accounts.length === 1 ? accounts[0] : undefined;
      const accountTargetId = targetId ?? implicitTarget?.id;
      if (store && accountTargetId) {
        const home = store.homeOf(accountTargetId);
        await closeAccountProcesses(accountTargetId);
        clearAntigravityAccountCredentials(home);
        store.remove(accountTargetId);
        if (deps.getCurrentAccount?.() === accountTargetId) deps.setCurrentAccount?.(store.selectAccount());
        if (targetId) {
          ctx.ui.notify("Antigravity ACP: removed account " + targetId + ".", "info");
          return;
        }
      }
      const { keychainRemoved, keyringRemoved, ompMarker } = await deps.auth.performCommandLogout(ctx);
      // Keep the confirmation terse; /antigravity-acp account shows the details.
      ctx.ui.notify(formatLogoutSummary({ keychainRemoved, keyringRemoved, ompMarker }), "info");
      return;
    }

    if (command === "use") {
      const store = deps.accountStore;
      if (!store) throw new Error("Multi-account store is not available in this host");
      if (!value) throw new Error("Usage: /antigravity-acp use <account-id>");
      const id = normalizeAccountId(value);
      if (!id || !store.get(id)) throw new Error("Unknown account: " + (value ?? ""));
      deps.setCurrentAccount?.(id);
      store.markUsed(id);
      const email = store.emailOf(id);
      ctx.ui.notify("Antigravity ACP: active account is now " + id + (email ? " <" + email + ">" : "") + ".", "info");
      return;
    }

    if (command === "accounts") {
      const store = deps.accountStore;
      if (!store) throw new Error("Multi-account store is not available in this host");
      const current = deps.getCurrentAccount?.();
      const snapshot = store.parsed();
      const now = Date.now();
      const rows = snapshot.accounts.map((a) => {
        const info = inspectStoreAccount(store, a.id);
        const active = a.id === current ? " (active)" : "";
        const cool = a.quotaExhaustedUntil !== undefined && a.quotaExhaustedUntil > now ? " · quota cooldown" : "";
        return a.id + active + (info.email ? " <" + info.email + ">" : "") + " · " + info.health.status + cool;
      });
      const primary = store.primaryHealth();
      const primaryEmail = await profileAccountEmail();
      const readyStatus = (status: string) => status === "api-key-env" || status === "oauth-refreshable" || status === "gcp-adc";
      const anyReady = readyStatus(primary.status) || snapshot.accounts.some(account => readyStatus(store.healthOf(account.id).status));
      const legacyHint = anyReady ? undefined : await legacyLoginHint();
      const selector = snapshot.selector ?? DEFAULT_SELECTOR_STRATEGY;
      const cooldownMs = snapshot.cooldownMs ?? DEFAULT_COOLDOWN_MS;

      ctx.ui.notify(section("Antigravity ACP accounts", [
        ["Selector", selector + " · cooldown " + Math.round(cooldownMs / 1000) + "s"],
        ["Primary profile", primary.status + (primaryEmail ? " <" + primaryEmail + ">" : "")],
        ["Legacy login", legacyHint],
        ...rows.map((row, i) => ["Account " + (i + 1), row] as DisplayField),
      ]), "info");
      return;
    }

    if (command === "account") {
      if (value) throw new Error("Usage: /antigravity-acp account");
      await deps.syncFollowedPermissions?.();
      const auth = await inspectProfileAuth();
      let ompSource: string | undefined;
      try { ompSource = ctx?.modelRegistry?.authStorage?.keys?.describe?.("antigravity-acp-provider", sessionIdOf(ctx)); } catch { /* host version dependent */ }
      // Reading saved state needs no live runtime; show live numbers only
      // when a runtime for this session already exists.
      const bundle = deps.peekRuntimeForSession(sessionIdOf(ctx));
      const snapshot = await bundle?.runtime.snapshot();
      const permissionMode = deps.getPermissionMode();
      const omp = ompCredentialSummary(ctx);
      const sessionId = sessionIdOf(ctx);
      const ompApiKey = await resolveOmpApiKey(ctx, sessionId);
      const accountEmail = ompApiKey || auth.status === "api-key-env" || auth.status === "gcp-adc"
        ? undefined
        : await profileAccountEmail();
      const profileReady = auth.status === "api-key-env" || auth.status === "oauth-refreshable" || auth.status === "gcp-adc";
      const legacyHint = ompApiKey || profileReady ? undefined : await legacyLoginHint();
      const googleAccount = ompApiKey
        ? "signed in · OMP API key"
        : auth.status === "api-key-env"
          ? "signed in · GEMINI_API_KEY"
          : auth.status === "gcp-adc"
            ? "signed in · gcloud Application Default Credentials"
            : accountEmail
              ?? (auth.keyring === true ? "signed in · system keyring entry; email unavailable"
                : auth.status === "oauth-refreshable" ? "signed in · token file; email unavailable"
                // Legacy diagnostics only: isolated profiles never report the global keychain.
                : (!deps.accountStore && (await keychain.present()) === true)
                  ? (process.platform === "win32"
                    ? "signed in · Windows Credential Manager; email unavailable"
                    : "signed in · keychain token; email unavailable")
                  : "not signed in");
      const marker = omp.present === undefined ? "unknown; host did not expose the credential store"
        : omp.present ? `present · ${omp.record} · authorized ${omp.authorizedAt ?? "unknown time"}${omp.email && omp.email !== accountEmail ? ` · account ${omp.email}` : ""}`
        : "not stored; run /login or /antigravity-acp login";
      const fields: DisplayField[] = [
        ["Google account", googleAccount],
        ["ACP authentication", `${auth.status}${auth.authType ? ` · ${auth.authType}` : ""}`],
        ["Credential storage", credentialStorageDescription()],
        ["Legacy login", legacyHint],
        ["OMP login marker", marker],
        ["OMP auth source", ompSource],
        ["Saved ACP sessions", deps.getSavedSessionCount()],
        ["Permission", (() => {
          const label = permissionMode === "auto_edit" ? "auto-edit" : permissionMode;
          return deps.getPermissionPreference?.() === "follow" ? `${label} (follow OMP)` : label;
        })()],
        ["Active sessions", snapshot?.bindings ?? 0],
        ["Token ownership", "Google OAuth tokens stay in Antigravity-owned storage; OMP stores only a non-secret marker."],
        ["Logout", `${LOGOUT_SCOPE_HINT} OMP /logout also finishes the local cleanup.`],
      ];
      const ompEmail = "email" in omp ? omp.email : undefined;
      const ompError = "error" in omp ? omp.error : undefined;
      if (ompError) fields.push(["OMP warning", ompError]);
      if (accountEmail && ompEmail && ompEmail !== accountEmail) {
        fields.push(["Account warning", "The OMP marker and Antigravity token identify different accounts."]);
      }
      ctx.ui.notify(section("Antigravity ACP account", fields), "info");
      return;
    }

    if (command === "usage") {
      const currentSettings = deps.getContextSettings();
      const configured = currentSettings.defaults.usageMode ?? DEFAULT_USAGE_MODE;
      const overridden = process.env.OMP_ACP_USAGE === "off";
      const effective = overridden ? "off" : configured;
      const sections = [section("ACP usage", [["Queries", `${configured} → ${effective}${overridden ? " · OMP_ACP_USAGE=off override" : ""}`]])];
      let visibleConnections = 0;
      for (const connection of deps.connections) {
        const fields: DisplayField[] = [];
        for (const [sessionId, usage] of connection.contextUsage) {
          const ompWindow = connection.getOmpContextWindow?.(sessionId);
          fields.push([`Context ${sessionId}`, `${formatNumber(usage.used)} / ${formatNumber(usage.size)} ACP tokens${ompWindow === undefined ? "" : ` · OMP window ${formatNumber(ompWindow)}`}`]);
        }
        for (const records of connection.compactions.values()) {
          for (const record of records.values()) {
            fields.push([`Compaction ${record.sessionId}/${record.compactionId}`, record.status]);
            if (record.error) fields.push([`Compaction error ${record.compactionId}`, record.error]);
          }
        }
        for (const [sessionId, accounting] of connection.usageStatus) {
          fields.push([`Accounting ${sessionId}`, `${accounting.source} · cache ${accounting.cache}`]);
          if (accounting.error) fields.push([`Accounting error ${sessionId}`, accounting.error]);
        }
        if (connection.activePrompts) fields.push(["Active prompts", connection.activePrompts]);
        if (fields.length) sections.push(section(`Connection ${++visibleConnections}`, fields));
      }
      ctx.ui.notify(sections.join("\n\n"), "info");
      return;
    }

    if (command === "refresh") {
      if (value !== undefined) throw new Error("Usage: /antigravity-acp refresh");
      await deps.syncFollowedPermissions?.();
      const apiKey = await resolveOmpApiKey(ctx, sessionIdOf(ctx));
      const refreshed = await deps.catalog.refresh(deps.getContextSettings(), apiKey);
      deps.onModelsUpdated(refreshed);
      const fields: DisplayField[] = [["Models", refreshed.length ? refreshed.map(model => model.id).join(", ") : "none advertised"]];
      // Only a successful catalog makes the selector meaningful; a config
      // write must never turn a refresh into a failure.
      if (refreshed.length > 0 && deps.ompAgentDir) {
        try {
          const ompConfigPath = resolveOmpConfigPath(deps.ompAgentDir);
          if (ompConfigPath) {
            const whitelist = await ensureProviderModelsEnabled(ompConfigPath);
            if (whitelist.changed) {
              fields.push(["OMP whitelist", `${PROVIDER_MODEL_SELECTOR} added to ${whitelist.path}. Restart OMP or reopen /model to list the models.`]);
            } else if (whitelist.reason === "unsupported") {
              fields.push(["OMP whitelist warning", `${whitelist.path}: enabledModels is not a supported YAML shape; add ${PROVIDER_MODEL_SELECTOR} manually.`]);
            }
          }
        } catch (error) {
          fields.push(["OMP whitelist warning", `OMP config in ${deps.ompAgentDir}: ${errorMessageOf(error)}`]);
        }
      }
      ctx.ui.notify(section("ACP model cache refreshed", fields), "info");
      return;
    }

    if (command === "update") {
      if (parts.length > 2 || (value !== undefined && value !== "check")) {
        throw new Error("Usage: /antigravity-acp update [check]");
      }
      if (!deps.updateManagedRuntime) {
        throw new Error("Managed runtime updates are not available in this host.");
      }
      const checkOnly = value === "check";
      const result = await deps.updateManagedRuntime({
        checkOnly,
        onProgress: (message) => ctx.ui.notify(message, "info"),
      });
      ctx.ui.notify(section(
        checkOnly ? "Antigravity ACP runtime check" : "Antigravity ACP runtime update",
        [
          ["Channel", result.channel],
          ["Installed", result.installedVersion],
          ["Approved", result.approvedVersion],
          ["Latest", result.latestVersion],
          ["Update available", result.updateAvailable === undefined ? undefined : result.updateAvailable ? "yes" : "no"],
          ["Approval pending", result.approvalPending ? "yes (official registry is ahead of signed manifest)" : undefined],
          ["Changed", result.changed === undefined ? undefined : result.changed ? "yes" : "no"],
          ["Result", result.message],
        ],
      ), "info");
      return;
    }

    if (command === "doctor") {
      if (value !== undefined) throw new Error("Usage: /antigravity-acp doctor");
      const sessionId = sessionIdOf(ctx);
      const auth = await inspectProfileAuth();
      const ompApiKey = await resolveOmpApiKey(ctx, sessionId);
      const omp = ompCredentialSummary(ctx);
      const ready = await anyProfileReady(ompApiKey);
      const legacyHint = ready ? undefined : await legacyLoginHint();
      const launchPlan = deps.inspectLaunchPlan ? await deps.inspectLaunchPlan().catch(() => undefined) : undefined;
      let setup: RuntimeSetupStatus | undefined;
      try { setup = deps.getRuntimeSetup?.(); } catch { setup = undefined; }
      const policy = deps.getToolPolicy();
      const requestedPermission = deps.peekPermissionMode?.() ?? deps.getPermissionMode();
      const requestedLabel = requestedPermission === "auto_edit" ? "auto-edit" : requestedPermission;
      const permissionDisplay = deps.getPermissionPreference?.() === "follow"
        ? `${requestedLabel} (follow OMP)` : requestedLabel;
      const sharedEnabled = deps.isSharedDaemonEnabled?.() === true;
      const sharedDaemons = deps.inspectSharedDaemons ? await deps.inspectSharedDaemons().catch(() => []) : [];
      const audit = deps.getLastToolAudit?.();
      const diagnostics = deps.getDiagnosticsStatus?.();
      const cleanupStatus = deps.cleanup.status?.();
      const sections: string[] = [];

      const activeChannel = launchPlan?.source ?? setup?.launch?.source ?? setup?.channel ?? "missing";
      const activeBinary = launchPlan?.cliPath
        ?? (launchPlan?.target?.kind === "direct" ? launchPlan.target.value.command : launchPlan?.target?.path)
        ?? (launchPlan ? undefined : setup?.launch?.command);
      const managedChannel = activeChannel === "managed" || activeChannel === "managed-acp";

      sections.push(section("Runtime", [
        ["Channel", activeChannel],
        ["Configured source", deps.getRuntimeSourcePreference?.()],
        ["Binary", activeBinary],
        ["CLI version", launchPlan?.cliVersion],
        ["Managed version", setup?.installedVersion ?? launchPlan?.managedVersion],
        ["Approved version", setup?.approvedVersion],
        ["Update mode", setup?.updateMode],
        ["Update available", managedChannel && setup?.installedVersion ? (setup.updateAvailable ? "yes" : "no") : undefined],
        ["Background error", setup?.backgroundError],
      ]));

      sections.push(section("Authentication", [
        ["Ready", ready ? "yes" : "no"],
        ["ACP status", `${auth.status}${auth.authType ? ` · ${auth.authType}` : ""}`],
        ["Storage", credentialStorageDescription()],
        ["Legacy login", legacyHint],
        ["OMP API key", ompApiKey ? "present" : undefined],
        ["OMP marker", omp.present === undefined ? "unknown" : omp.present ? "present" : "missing"],
        ["Logout", LOGOUT_SCOPE_HINT],
        ["Force file storage", (deps.accountStore ? deps.accountStore.primaryProfileEnv().AGY_ACP_FORCE_FILE_STORAGE : process.env.AGY_ACP_FORCE_FILE_STORAGE) || undefined],
      ]));

      sections.push(section("Policies & transport", [
        ["Permission", permissionDisplay],
        ["Native tools", policy.nativeTools],
        ["Tool debug", policy.debugToolUpdates ? "on" : "off"],
        ["Warmup", deps.isWarmupEnabled === undefined ? undefined : deps.isWarmupEnabled() ? "on" : "off"],
        ["Shared daemon", `${sharedEnabled ? "on" : "off"}${sharedDaemons.length ? ` · ${sharedDaemons.length} active` : ""}`],
        ["Saved sessions", deps.getSavedSessionCount()],
      ]));

      if (audit) {
        sections.push(section("Tool projection (last turn)", [
          ["Offered", audit.offered.length],
          ["Bridged", audit.available.length],
          ["Omitted", audit.omitted.length],
          ...audit.omitted.slice(0, 12).map((item): DisplayField => [`Omitted ${item.name}`, item.reason]),
          ...(audit.omitted.length > 12 ? [["Omitted more", `${audit.omitted.length - 12} additional tools`] as DisplayField] : []),
        ]));
      }

      if (cleanupStatus) {
        sections.push(section("Cleanup", [
          ["Mode", cleanupStatus.mode],
          ["Owned sessions", cleanupStatus.owned],
          ["Failures", cleanupStatus.failures || undefined],
          ["Warning", cleanupStatus.warning],
        ]));
      }

      if (diagnostics && (diagnostics.enabled || diagnostics.samples > 0 || diagnostics.rebuilds.count > 0)) {
        const stageEntries = Object.entries(diagnostics.stages)
          .slice(0, 8)
          .map(([stage, stats]): DisplayField => [stage, `${stats.count} calls · median ${stats.medianMs} ms · max ${stats.maxMs} ms`]);
        const rebuildSummary = Object.entries(diagnostics.rebuilds.byReason)
          .map(([reason, count]) => `${reason}=${count}`)
          .join(", ");
        sections.push(section("Diagnostics", [
          ["Enabled", diagnostics.enabled ? "yes" : "no"],
          ["Samples", `${diagnostics.samples} / ${diagnostics.capacity}`],
          ["Rebuilds", rebuildSummary || diagnostics.rebuilds.count],
          ...stageEntries,
        ]));
      }

      ctx.ui.notify(["Antigravity ACP doctor (read-only)", ...sections].join("\n\n"), "info");
      return;
    }

    if (command === "permissions") {
      if (!value || !["default", "auto-edit", "yolo", "follow"].includes(value) || parts.length > 2) {
        throw new Error("Usage: /antigravity-acp permissions default|auto-edit|yolo|follow");
      }
      const mode = value.replace("-", "_");
      const current = deps.getPermissionPreference?.() ?? deps.getPermissionMode();
      if (mode !== current) {
        saveAdapterPermissionMode(mode as AdapterPermissionMode, deps.configPath);
        deps.setPermissionModeState(mode);
        await deps.closeAllRuntimes();
      }
      if (mode === "follow") await deps.syncFollowedPermissions?.();
    }
    if (command && command !== "status" && command !== "permissions") {
      throw new Error(USAGE_ERROR);
    }
    if (command === "status" && value !== undefined) throw new Error(USAGE_ERROR);

    // Both status and the permissions command report a live runtime snapshot.
    if (!command || command === "status") await deps.syncFollowedPermissions?.();
    const sessionId = sessionIdOf(ctx);
    const lease = deps.acquireRuntimeForSessionAsync
      ? await deps.acquireRuntimeForSessionAsync(sessionId)
      : deps.acquireRuntimeForSession
        ? deps.acquireRuntimeForSession(sessionId)
        : { value: deps.getRuntimeForSession(sessionId), release: () => {} };
    try {
      const snapshot = await lease.value.runtime.snapshot();
      const policy = deps.getToolPolicy();
      const requestedPermission = deps.getPermissionMode();
      const requestedLabel = requestedPermission === "auto_edit" ? "auto-edit" : requestedPermission;
      const requestedDisplay = deps.getPermissionPreference?.() === "follow"
        ? `${requestedLabel} (follow OMP)` : requestedLabel;
      const wireLabel = snapshot.permissionMode === "auto_edit" ? "auto-edit" : snapshot.permissionMode;
      const versions = [...new Set(snapshot.processes.map(process => process.agentVersion).filter((version): version is string => Boolean(version)))];
      const channels = [...new Set([...deps.connections].map(connection => connection.toolRouting?.channel).filter((channel): channel is "pending" | "system-append" | "legacy-prompt" => Boolean(channel)))];
      const thinking = [...deps.connections].map(connection => connection.confirmedThinking).filter((value): value is { model: string; effort: string } => Boolean(value));
      const stopped = snapshot.processes.filter(process => process.alive === false).length;
      const ignoredNoise = snapshot.processes.reduce((total, process) => total + (process.ignoredStdoutNoiseLines ?? 0), 0);
      const ompApiKey = await resolveOmpApiKey(ctx, sessionId);
      const ready = await anyProfileReady(ompApiKey);
      const login = ready ? "ready" : `not ready · ${(await inspectProfileAuth()).status}`;
      const legacyHint = ready ? undefined : await legacyLoginHint();
      const sharedEnabled = deps.isSharedDaemonEnabled?.() === true;
      const sharedDaemons = deps.inspectSharedDaemons ? await deps.inspectSharedDaemons().catch(() => []) : [];
      const sharedSummary = sharedDaemons.length > 0
        ? `${sharedEnabled ? "on" : "active"} · ${sharedDaemons.map(daemon =>
          `pid ${daemon.pid} (${daemon.clients} client${daemon.clients === 1 ? "" : "s"}, ${daemon.sessions} session${daemon.sessions === 1 ? "" : "s"})`).join(", ")}`
        : sharedEnabled ? "on · idle (no daemon running)" : undefined;
      ctx.ui.notify(section("Antigravity ACP (OMP adapter)", [
        ["Login", login],
        ["Legacy login", legacyHint],
        ["Logout", LOGOUT_SCOPE_HINT],
        ["Runtime", versions.join(", ") || undefined],
        ["Shared daemon", sharedSummary],
        ["Native channel", channels.join(", ") || undefined],
        ["Permission", requestedDisplay === wireLabel ? requestedDisplay : `requested ${requestedDisplay} → wire ${wireLabel}`],
        ["Native tools", policy.nativeTools],
        ["Tool debug", policy.debugToolUpdates ? "on" : undefined],
        ["Thinking", thinking.map(value => `${value.model}=${value.effort}`).join(", ") || undefined],
        ["Usage record", formatUsageRecord(snapshot.metrics)],
        ["Latest quota", snapshot.metrics.latestQuota ? formatLatestQuota(snapshot.metrics.latestQuota) : undefined],
        ["Active sessions", snapshot.bindings],
        ["Runtime warning", stopped ? `${stopped} stopped process${stopped === 1 ? "" : "es"}` : undefined],
        ["API warning", ignoredNoise ? `${formatNumber(ignoredNoise)} ignored stdout noise line${ignoredNoise === 1 ? "" : "s"}` : undefined],
      ]), "info");
    } finally {
      lease.release();
    }
  };
}
