import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMissingFileError, withConfigLock, writeJsonAtomic } from "./fs-atomic.ts";

export type AdapterPermissionMode = "default" | "auto_edit" | "yolo" | "follow";
export type EffectivePermissionMode = Exclude<AdapterPermissionMode, "follow">;
export type OmpApprovalMode = "always-ask" | "always-ask-cached" | "write" | "yolo";
export type AdapterRuntimeUpdateMode = "automatic" | "notify" | "manual";
export type RuntimeSourcePreference = "auto" | "cli" | "managed" | "managed-acp";
export type AdapterUsageMode = "auto" | "off";
export type AdapterNativeToolMode = "prefer" | "disabled" | "search";

export interface AdapterConfig {
  permissions: AdapterPermissionMode;
  runtimeUpdates: AdapterRuntimeUpdateMode;
  runtimeSource: RuntimeSourcePreference;
  nativeTools: AdapterNativeToolMode;
  debugToolUpdates: boolean;
  usageMode: AdapterUsageMode;
  diagnostics: boolean;
  sharedDaemon: boolean;
}

export interface AdapterConfigSeed {
  nativeTools?: AdapterNativeToolMode;
  debugToolUpdates?: boolean;
  usageMode?: AdapterUsageMode;
  diagnostics?: boolean;
  sharedDaemon?: boolean;
}

const DEFAULTS: AdapterConfig = {
  permissions: "follow",
  runtimeUpdates: "automatic",
  runtimeSource: "auto",
  nativeTools: "disabled",
  debugToolUpdates: false,
  usageMode: "off",
  diagnostics: false,
  sharedDaemon: false,
};

function seeded(seed: AdapterConfigSeed): AdapterConfig {
  return {
    ...DEFAULTS,
    nativeTools: seed.nativeTools ?? DEFAULTS.nativeTools,
    debugToolUpdates: seed.debugToolUpdates ?? DEFAULTS.debugToolUpdates,
    usageMode: seed.usageMode ?? DEFAULTS.usageMode,
    diagnostics: seed.diagnostics ?? DEFAULTS.diagnostics,
    sharedDaemon: seed.sharedDaemon ?? DEFAULTS.sharedDaemon,
  };
}

export function loadAdapterConfig(file: string, seed: AdapterConfigSeed = {}): AdapterConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return seeded(seed);
  }
  return parseAdapterConfig(parsed, seed);
}

function parseAdapterConfig(parsed: unknown, seed: AdapterConfigSeed): AdapterConfig {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return seeded(seed);
  const record = parsed as Record<string, unknown>;
  const runtimeSource = record.runtimeSource;
  if (
    runtimeSource !== undefined &&
    runtimeSource !== "auto" &&
    runtimeSource !== "cli" &&
    runtimeSource !== "managed" &&
    runtimeSource !== "managed-acp"
  ) {
    throw new Error('runtimeSource must be "auto", "cli", "managed", or "managed-acp"');
  }
  if (record.nativeTools !== undefined && record.nativeTools !== "prefer" && record.nativeTools !== "disabled" && record.nativeTools !== "search") {
    throw new Error("nativeTools must be prefer, disabled, or search");
  }
  if (record.debugToolUpdates !== undefined && typeof record.debugToolUpdates !== "boolean") {
    throw new Error("debugToolUpdates must be boolean");
  }
  if (record.usageMode !== undefined && record.usageMode !== "auto" && record.usageMode !== "off") {
    throw new Error("usageMode must be auto or off");
  }
  if (record.diagnostics !== undefined && typeof record.diagnostics !== "boolean") {
    throw new Error("diagnostics must be boolean");
  }
  if (record.sharedDaemon !== undefined && typeof record.sharedDaemon !== "boolean") {
    throw new Error("sharedDaemon must be boolean");
  }
  const rawPermissions = record.permissions === "auto-edit" ? "auto_edit" : record.permissions;
  const rawRuntimeUpdates = record.runtimeUpdates === "off" ? "manual" : record.runtimeUpdates;
  return {
    permissions: rawPermissions === "default" || rawPermissions === "auto_edit"
      || rawPermissions === "yolo" || rawPermissions === "follow"
      ? rawPermissions : DEFAULTS.permissions,
    runtimeUpdates: rawRuntimeUpdates === "automatic" || rawRuntimeUpdates === "notify" || rawRuntimeUpdates === "manual"
      ? rawRuntimeUpdates : DEFAULTS.runtimeUpdates,
    runtimeSource: runtimeSource ?? DEFAULTS.runtimeSource,
    nativeTools: record.nativeTools ?? seed.nativeTools ?? DEFAULTS.nativeTools,
    debugToolUpdates: record.debugToolUpdates ?? seed.debugToolUpdates ?? DEFAULTS.debugToolUpdates,
    usageMode: record.usageMode ?? seed.usageMode ?? DEFAULTS.usageMode,
    diagnostics: record.diagnostics ?? seed.diagnostics ?? DEFAULTS.diagnostics,
    sharedDaemon: record.sharedDaemon ?? seed.sharedDaemon ?? DEFAULTS.sharedDaemon,
  };
}

export function updateAdapterConfig(file: string, patch: Partial<AdapterConfig>, seed: AdapterConfigSeed = {}): AdapterConfig {
  return withConfigLock(file, () => {
    let existing: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Adapter config must be a JSON object");
      }
      existing = parsed as Record<string, unknown>;
    } catch (error) {
      if (!isMissingFileError(error)) throw error;
    }
    const merged = { ...existing, ...patch };
    const config = parseAdapterConfig(merged, seed);
    const nextOnDisk = { ...existing };
    // Normalize present keys without persisting defaults or legacy seed values.
    for (const key of Object.keys(config) as (keyof AdapterConfig)[]) {
      if (Object.hasOwn(merged, key)) nextOnDisk[key] = config[key];
    }
    writeJsonAtomic(file, nextOnDisk);
    return config;
  });
}

export function saveAdapterPermissionMode(mode: AdapterPermissionMode, file: string): void {
  updateAdapterConfig(file, { permissions: mode });
}

export function loadRuntimeSourcePreference(stateDir: string): RuntimeSourcePreference {
  return loadAdapterConfig(path.join(stateDir, "config.json")).runtimeSource;
}

// Opt-in shared ACP daemon: an explicit environment flag overrides config.json;
// unrecognized values fail closed to false so a typo never enables sharing.
export function resolveSharedDaemonEnabled(configured: boolean, env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.OMP_ACP_SHARED_DAEMON?.trim().toLowerCase();
  if (raw === undefined || raw === "") return configured;
  if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  return false;
}

export function parseSharedDaemonIdleMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.OMP_ACP_SHARED_DAEMON_IDLE_MS;
  if (raw === undefined || raw.trim() === "") return 900_000;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > 2_147_483_647 || (value > 0 && value < 1000)) {
    throw new Error("OMP_ACP_SHARED_DAEMON_IDLE_MS must be 0 (disabled) or an integer between 1000 and 2147483647");
  }
  return value;
}

const OMP_APPROVAL_MODES = new Set<OmpApprovalMode>(["always-ask", "always-ask-cached", "write", "yolo"]);

function yamlScalar(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') || trimmed.startsWith("'")) {
    const quote = trimmed[0]!;
    for (let index = 1; index < trimmed.length; index++) {
      const char = trimmed[index]!;
      if (quote === '"' && char === "\\") {
        index++;
        continue;
      }
      if (char === quote) {
        if (quote === "'" && trimmed[index + 1] === "'") {
          index++;
          continue;
        }
        return trimmed.slice(1, index);
      }
    }
  }
  return trimmed.replace(/\s+#.*$/u, "").trim();
}

function approvalModeValue(value: string): OmpApprovalMode | undefined {
  const parsed = yamlScalar(value);
  return OMP_APPROVAL_MODES.has(parsed as OmpApprovalMode) ? parsed as OmpApprovalMode : undefined;
}

function approvalModeFromParsed(parsed: unknown): OmpApprovalMode | undefined {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const tools = record.tools;
  const nested = tools && typeof tools === "object" && !Array.isArray(tools)
    ? (tools as Record<string, unknown>).approvalMode
    : undefined;
  const raw = typeof nested === "string" ? nested
    : typeof record["tools.approvalMode"] === "string" ? record["tools.approvalMode"] : undefined;
  return raw !== undefined && OMP_APPROVAL_MODES.has(raw as OmpApprovalMode) ? raw as OmpApprovalMode : undefined;
}

// OMP settings are YAML. Prefer Bun's built-in YAML parser when running under
// OMP so quoted keys and full YAML syntax match OMP exactly; fall back to a
// zero-dependency JSON + YAML scanner under Node.
function readApprovalMode(file: string): OmpApprovalMode | undefined {
  let text: string;
  try { text = fs.readFileSync(file, "utf8"); } catch { return undefined; }
  const bunYaml = (globalThis as { Bun?: { YAML?: { parse?: (source: string) => unknown } } }).Bun?.YAML?.parse;
  if (typeof bunYaml === "function") {
    try { return approvalModeFromParsed(bunYaml(text)); } catch { return undefined; }
  }
  if (text.trimStart().startsWith("{")) {
    try { return approvalModeFromParsed(JSON.parse(text)); } catch { /* fall through to line scanner */ }
  }
  let inTools = false;
  let childIndent: number | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trimEnd();
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.length - line.trimStart().length;
    const body = line.trim();
    if (indent === 0) {
      inTools = /^(?:"tools"|'tools'|tools)\s*:\s*(?:#.*)?$/u.test(body);
      childIndent = undefined;
      const inline = /^(?:"tools"|'tools'|tools)\s*:\s*\{(.*)\}\s*(?:#.*)?$/u.exec(body);
      if (inline) {
        for (const part of inline[1]!.split(",")) {
          const match = /^\s*(?:"approvalMode"|'approvalMode'|approvalMode)\s*:\s*(.+?)\s*$/u.exec(part);
          if (match) return approvalModeValue(match[1]!);
        }
      }
      const dotted = /^(?:"tools\.approvalMode"|'tools\.approvalMode'|tools\.approvalMode)\s*:\s*(.+)$/u.exec(body);
      if (dotted) return approvalModeValue(dotted[1]!);
      continue;
    }
    if (!inTools) continue;
    if (childIndent === undefined) childIndent = indent;
    if (indent < childIndent) { inTools = false; continue; }
    if (indent !== childIndent) continue;
    const match = /^(?:"approvalMode"|'approvalMode'|approvalMode)\s*:\s*(.+)$/u.exec(body);
    if (match) return approvalModeValue(match[1]!);
  }
  return undefined;
}

function approvalModeArg(argv: readonly string[]): OmpApprovalMode | undefined {
  const terminator = argv.indexOf("--");
  if (terminator !== -1) argv = argv.slice(0, terminator);
  let matched: OmpApprovalMode | undefined;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--auto-approve") {
      matched = "yolo";
      continue;
    }
    let value: string | undefined;
    if (arg === "--approval-mode") {
      if (index + 1 < argv.length) {
        value = argv[index + 1];
        index++;
      }
    } else if (arg.startsWith("--approval-mode=")) {
      value = arg.slice("--approval-mode=".length);
    }
    if (value !== undefined && OMP_APPROVAL_MODES.has(value as OmpApprovalMode)) {
      matched = value as OmpApprovalMode;
    }
  }
  return matched;
}

function configOverlayArgs(argv: readonly string[], cwd: string): string[] {
  const overlays: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--") break;
    let raw: string | undefined;
    if (arg === "--config") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) continue;
      raw = value;
      index++;
    } else if (arg.startsWith("--config=")) {
      raw = arg.slice("--config=".length);
    }
    if (!raw) continue;
    if (raw.startsWith("~/") || raw.startsWith("~\\")) raw = path.join(os.homedir(), raw.slice(2));
    overlays.push(path.resolve(cwd, raw));
  }
  return overlays;
}

/** Explicit approval flags override CLI overlays, project config, and agent config. */
export function readOmpApprovalMode(
  agentDir: string,
  cwd = process.cwd(),
  argv: readonly string[] = process.argv,
): OmpApprovalMode | undefined {
  const override = approvalModeArg(argv);
  if (override) return override;
  let mode: OmpApprovalMode | undefined;
  for (const file of [
    path.join(agentDir, "config.yml"),
    path.join(agentDir, "config.yaml"),
    path.join(cwd, ".omp", "config.yml"),
    path.join(cwd, ".omp", "config.yaml"),
    ...configOverlayArgs(argv, cwd),
  ]) {
    const next = readApprovalMode(file);
    if (next) mode = next;
  }
  return mode;
}

export function resolveAdapterPermissionMode(
  preference: AdapterPermissionMode,
  agentDir: string,
  cwd = process.cwd(),
): EffectivePermissionMode {
  if (preference !== "follow") return preference;
  switch (readOmpApprovalMode(agentDir, cwd)) {
    case "yolo": return "yolo";
    case "write": return "auto_edit";
    default: return "default";
  }
}
