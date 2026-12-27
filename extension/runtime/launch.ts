// Google ships the same ACP server through two channels: the registry-signed
// runtime installed under ~/.local/opt/agy-acp, and the agy CLI, which bundles
// a newer server behind its `acp` subcommand. This module resolves one
// immutable launch plan per adapter instance: the exact spawn target, the
// managed-install decision, and the quota channel.
//
// `AGY_ACP_BIN` is only ever read. Spawning uses the plan's target, so a later
// change to shared process state cannot redirect an already selected runtime.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { loadRuntimeSourcePreference } from "../adapter-config.ts";
import { writeJsonAtomic } from "../fs-atomic.ts";
import { resolveManagedAgyCli, verifyManagedAgyCli } from "./agy-cli.ts";

const execFileAsync = promisify(execFile);

const CLI_VERSION_TIMEOUT_MS = 5000;
const RUNTIME_SOURCE_RECORD = "acp-runtime-source.json";

export type DirectCommand = { command: string; args: readonly string[] };

// A CLI plan spawns either a direct native executable (Windows `.exe`, avoiding
// a transient `cmd.exe` batch hop) or the validated wrapper script.
export type SpawnTarget =
  | { kind: "direct"; value: DirectCommand }
  | { kind: "wrapper"; path: string; sha256: string };

export interface ResolveLaunchOptions {
  autoApproveProcess?: boolean;
}
export type RuntimeLaunchSource = "env" | "cli" | "managed" | "managed-acp";

export function isCliLaunchSource(source: RuntimeLaunchSource): source is "cli" | "managed" {
  return source === "cli" || source === "managed";
}

export type LaunchQuota =
  | { kind: "cli"; cliPath: string }
  | { kind: "acp"; value: DirectCommand }
  | { kind: "none" };

export interface RuntimeLaunchPlan {
  source: RuntimeLaunchSource;
  /**
   * Absent only while `installManaged` still has to install the managed
   * runtime: every other plan carries the exact spawn target.
   */
  target?: SpawnTarget;
  // Derived from this plan, never rediscovered from another source.
  quota: LaunchQuota;
  // True when `runtimeSource: "auto"` selected the managed channel, so the
  // adapter may install it or check for runtime updates.
  installManaged: boolean;
  cliPath?: string;
  cliVersion?: string;
  managedVersion?: string;
}

// The runtime-facing quota record: a CLI print-mode command or a short-lived
// ACP session against one exact command.
export type AcpQuotaSource =
  | { kind: "cli"; cliPath: string }
  | { kind: "acp"; command: string; args: readonly string[] };

export type AcpRequestedPermissionMode = "default" | "auto_edit" | "yolo";

export interface AcpPermissionProfile {
  requestedMode: AcpRequestedPermissionMode;
  wireMode: "default" | "auto_edit" | "yolo" | "accept-edits";
  autoApproveProcess: boolean;
}

// Permission mapping only needs the channel and the CLI version it reports.
export type PermissionPlan = Pick<RuntimeLaunchPlan, "source" | "cliVersion">;

export interface LaunchOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  musl?: boolean;
  signal?: AbortSignal;
}

interface AgyCli {
  path: string;
  version: string;
  // Identity of the exact executable the version came from. Windows reports
  // dev/ino 0 for every file, so the stamp also carries mtime, ctime and size.
  stamp?: string;
}

interface RecordedCliRuntime {
  cliPath: string;
  cliVersion: string;
  cliStamp?: string;
  managedVersion?: string;
}

// Resolve the launch plan the adapter will spawn. This writes the CLI wrapper
// and the recorded decision when the CLI channel is selected.
export function resolveRuntimeLaunchPlan(stateDir: string, options: LaunchOptions = {}): Promise<RuntimeLaunchPlan> {
  return buildLaunchPlan(stateDir, options, true);
}

// Resolve the same order without writing the wrapper or the recorded decision.
// Quota display and diagnostics must stay read-only.
export function inspectRuntimeLaunchPlan(stateDir: string, options: LaunchOptions = {}): Promise<RuntimeLaunchPlan> {
  return buildLaunchPlan(stateDir, options, false);
}

export function quotaSourceForPlan(plan: RuntimeLaunchPlan): AcpQuotaSource | undefined {
  if (plan.quota.kind === "cli") return { kind: "cli", cliPath: plan.quota.cliPath };
  if (plan.quota.kind === "acp") return { kind: "acp", command: plan.quota.value.command, args: plan.quota.value.args };
  return undefined;
}

export function resolveAcpPermissionProfile(
  plan: PermissionPlan | undefined,
  requestedMode: AcpRequestedPermissionMode,
): AcpPermissionProfile {
  const modernCli = plan !== undefined && isCliLaunchSource(plan.source) && plan.cliVersion !== undefined &&
    compareVersions(plan.cliVersion, "1.5.3") >= 0;
  return {
    requestedMode,
    wireMode: modernCli && requestedMode === "yolo" ? "default"
      : modernCli && requestedMode === "auto_edit" ? "accept-edits" : requestedMode,
    autoApproveProcess: modernCli && requestedMode === "yolo",
  };
}

// Turn the plan's target into the exact command the supervisor spawns. A CLI
// wrapper is verified against the selected sha256 and the executable bit first,
// so a tampered or replaced wrapper never runs. The wrapper path itself is the
// spawned target: the supervisor owns the Windows batch wrapping.
export function resolveLaunchTarget(
  plan: RuntimeLaunchPlan,
  options: ResolveLaunchOptions = {},
): DirectCommand {
  const target = plan.target;
  if (!target) {
    throw new Error(`No ACP runtime is installed for the ${plan.source} source. Install the managed runtime or provide a usable agy CLI.`);
  }
  if (target.kind === "direct") {
    if (isCliLaunchSource(plan.source) && options.autoApproveProcess && !target.value.args.includes("--dangerously-skip-permissions")) {
      return { command: target.value.command, args: [...target.value.args, "--dangerously-skip-permissions"] };
    }
    return { command: target.value.command, args: [...target.value.args] };
  }
  let actual: string;
  try {
    actual = sha256File(target.path);
  } catch {
    throw new Error(`Selected ACP CLI wrapper is missing: ${target.path}`);
  }
  if (actual !== target.sha256) throw new Error(`Selected ACP CLI wrapper changed after selection: ${target.path}`);
  if (!isExecutableFile(target.path)) throw new Error(`Selected ACP CLI wrapper is not executable: ${target.path}`);
  return { command: target.path, args: [] };
}

// The agy CLI acp subcommand ignores GEMINI_HOME and requires an absolute
// --gemini-dir flag to honor the isolated profile directory and custom agents.
export function withCliGeminiDir(
  plan: RuntimeLaunchPlan,
  target: DirectCommand,
  env: NodeJS.ProcessEnv = process.env,
): DirectCommand {
  if (!isCliLaunchSource(plan.source)) return target;
  const raw = env.GEMINI_HOME?.trim();
  if (!raw) return target;
  const hasGeminiDir = target.args.some(
    arg => arg === "--gemini-dir" || arg === "--gemini_dir" || arg.startsWith("--gemini-dir=") || arg.startsWith("--gemini_dir="),
  );
  if (hasGeminiDir) return target;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
  const expanded = raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")
    ? path.join(home, raw.slice(2))
    : raw;
  const geminiDir = path.dirname(path.join(expanded, "antigravity-acp"));
  if (!path.isAbsolute(geminiDir)) return target;
  return { command: target.command, args: [...target.args, "--gemini-dir", geminiDir] };
}

// The same verified target in the form a direct spawn needs. Windows cannot
// spawn a .cmd file without the command processor, so a direct caller gets the
// cmd wrapper explicitly; plan-driven spawning uses `resolveLaunchTarget` and
// leaves that to the supervisor.
export function resolveLaunchSpawn(
  plan: RuntimeLaunchPlan,
  platform: NodeJS.Platform = process.platform,
  options: ResolveLaunchOptions = {},
): DirectCommand {
  const target = resolveLaunchTarget(plan, options);
  if (plan.target?.kind !== "wrapper") return resolveCommandProbe(target.command, target.args, platform);
  return wrapperCommand(target.command, platform, target.args);
}

export function resolveManagedAcpCommand(
  home = os.homedir(), platform: NodeJS.Platform = process.platform,
): DirectCommand | undefined {
  const root = path.join(home, ".local", "opt", "agy-acp", "current");
  for (const name of platform === "win32" ? ["agy_acp_server.exe"] : ["agy_acp_server.par", "agy_acp_server.exe"]) {
    const command = path.join(root, name);
    if (isExecutableFile(command)) return { command, args: platform === "linux" ? ["--uid="] : [] };
  }
  return undefined;
}

async function buildLaunchPlan(
  stateDir: string,
  options: LaunchOptions,
  persist: boolean,
): Promise<RuntimeLaunchPlan> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const platform = options.platform ?? process.platform;
  const wrapper = cliWrapperPath(stateDir, platform);
  const configured = env.AGY_ACP_BIN?.trim();
  // A wrapper generated by this adapter is not a user override: it is the
  // adapter's own recorded CLI decision, so selection continues below.
  const configuredIsWrapper = configured !== undefined && pathsEqual(configured, wrapper, platform);
  if (configured && !configuredIsWrapper) {
    const command = explicitAcpCommand(configured, home, platform);
    return {
      source: "env",
      target: { kind: "direct", value: command },
      quota: { kind: "acp", value: command },
      installManaged: false,
    };
  }
  const runtimeSource = loadRuntimeSourcePreference(stateDir);
  let cachedManagedVersion: string | undefined;
  let managedVersionLoaded = false;
  const getManagedVersion = (): string | undefined => {
    if (!managedVersionLoaded) {
      cachedManagedVersion = readManagedVersion(home, platform, options.arch, options.musl);
      managedVersionLoaded = true;
    }
    return cachedManagedVersion;
  };
  const managedOptions = {
    home,
    platform,
    ...(options.arch !== undefined ? { arch: options.arch } : {}),
    ...(options.musl !== undefined ? { musl: options.musl } : {}),
  };
  const recorded = readRuntimeSourceRecord(stateDir);
  if (runtimeSource === "cli") {
    const cli = await findAgyCli(env, platform, recorded, options.signal);
    if (!cli) throw new Error('runtimeSource is "cli" in config.json, but no usable agy CLI was found. Install the CLI or set runtimeSource to "auto".');
    return cliPlan(stateDir, platform, cli, getManagedVersion(), persist, recorded);
  }
  if (runtimeSource === "managed") {
    const managed = resolveManagedAgyCli(managedOptions);
    if (!managed) {
      const legacy = resolveManagedAcpCommand(home, platform);
      if (legacy) return managedAcpPlan(legacy, readLegacyManagedVersion(home));
      throw new Error('runtimeSource is "managed" in config.json, but the managed agy CLI is missing. Run /antigravity-acp update to install it, or set runtimeSource to "auto".');
    }
    if (!(await verifyManagedAgyCli(managed))) {
      throw new Error('runtimeSource is "managed" in config.json, but the managed agy CLI failed integrity verification. Run /antigravity-acp update to repair it, or set runtimeSource to "auto".');
    }
    const probed = await probeAgyCli(managed.binary, env, options.signal);
    if (!probed) {
      throw new Error('runtimeSource is "managed" in config.json, but the managed agy CLI is unusable. Run /antigravity-acp update to repair it, or set runtimeSource to "auto".');
    }
    return managedCliPlan(managed.binary, probed.version, managed.version, false);
  }
  if (runtimeSource === "managed-acp") {
    const managed = resolveManagedAcpCommand(home, platform);
    if (!managed) {
      throw new Error('runtimeSource is "managed-acp" in config.json, but the legacy managed ACP runtime is missing. Run /antigravity-acp update to install it, or set runtimeSource to "auto".');
    }
    return managedAcpPlan(managed, readLegacyManagedVersion(home));
  }
  const cli = await findAgyCli(env, platform, recorded, options.signal);
  if (cli) {
    try {
      return cliPlan(stateDir, platform, cli, getManagedVersion(), persist, recorded);
    } catch {
      // Fall through to the recorded CLI or the managed runtime when wrapper persistence fails.
    }
  }
  if (configuredIsWrapper) {
    const recordedCli = await recordedCliRuntime(recorded, env, platform, options.signal);
    if (recordedCli) {
      try {
        return cliPlan(stateDir, platform, recordedCli, getManagedVersion(), persist, recorded);
      } catch {
        // Fall through to the managed runtime when wrapper persistence fails.
      }
    }
  }
  const managedCli = resolveManagedAgyCli(managedOptions);
  if (managedCli && await verifyManagedAgyCli(managedCli)) {
    const probed = await probeAgyCli(managedCli.binary, env, options.signal);
    if (probed) return managedCliPlan(managedCli.binary, probed.version, managedCli.version, true);
  }
  const managedVersion = getManagedVersion();
  return {
    source: "managed",
    quota: { kind: "none" },
    installManaged: true,
    ...(managedVersion !== undefined ? { managedVersion } : {}),
  };
}

function cliPlan(
  stateDir: string,
  platform: NodeJS.Platform,
  cli: AgyCli,
  managedVersion: string | undefined,
  persist: boolean,
  recorded?: RecordedCliRuntime,
): RuntimeLaunchPlan {
  const directWindowsExe = platform === "win32" && !isWindowsBatchFile(cli.path);
  const wrapper = cliWrapperPath(stateDir, platform);
  const script = directWindowsExe ? undefined : cliWrapperScript(cli.path, platform);
  const target: SpawnTarget = directWindowsExe
    ? { kind: "direct", value: { command: cli.path, args: ["acp", "--app_data_dir=antigravity-acp"] } }
    : { kind: "wrapper", path: wrapper, sha256: sha256Text(script!) };
  if (persist) {
    if (script !== undefined) writeCliWrapper(wrapper, script);
    const next: RecordedCliRuntime = {
      cliPath: cli.path,
      cliVersion: cli.version,
      ...(cli.stamp !== undefined ? { cliStamp: cli.stamp } : {}),
      ...(managedVersion !== undefined ? { managedVersion } : {}),
    };
    // The stamp is what lets the next launch skip `agy acp --version`; an
    // unchanged decision must not rewrite the record (or refresh decidedAt).
    if (!sameCliRecord(recorded, next, platform)) {
      writeRuntimeSourceRecord(stateDir, { source: "cli", ...next });
    }
  }
  return {
    source: "cli",
    target,
    quota: { kind: "cli", cliPath: cli.path },
    installManaged: false,
    cliPath: cli.path,
    cliVersion: cli.version,
    ...(managedVersion !== undefined ? { managedVersion } : {}),
  };
}

function managedCliPlan(
  binary: string,
  cliVersion: string,
  managedVersion: string | undefined,
  installManaged: boolean,
): RuntimeLaunchPlan {
  return {
    source: "managed",
    target: { kind: "direct", value: { command: binary, args: ["acp", "--app_data_dir=antigravity-acp"] } },
    quota: { kind: "cli", cliPath: binary },
    installManaged,
    cliPath: binary,
    cliVersion,
    ...(managedVersion !== undefined ? { managedVersion } : {}),
  };
}

function managedAcpPlan(managed: DirectCommand, managedVersion: string | undefined): RuntimeLaunchPlan {
  return {
    source: "managed-acp",
    target: { kind: "direct", value: managed },
    quota: { kind: "acp", value: managed },
    installManaged: false,
    ...(managedVersion !== undefined ? { managedVersion } : {}),
  };
}

function explicitAcpCommand(
  configured: string,
  home: string,
  platform: NodeJS.Platform,
): DirectCommand {
  const command = expandUserPath(configured, home, platform);
  if (platform !== "linux") return { command, args: [] };
  try {
    const fd = fs.openSync(command, "r");
    try {
      const prefix = Buffer.alloc(2);
      const count = fs.readSync(fd, prefix, 0, prefix.length, 0);
      return { command, args: prefix.subarray(0, count).toString("utf8") === "#!" ? [] : ["--uid="] };
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { command, args: [] };
  }
}

function readRuntimeSourceRecord(stateDir: string): RecordedCliRuntime | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(stateDir, RUNTIME_SOURCE_RECORD), "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const source = "source" in parsed ? parsed.source : undefined;
  const cliPath = "cliPath" in parsed ? parsed.cliPath : undefined;
  const cliVersion = "cliVersion" in parsed ? parsed.cliVersion : undefined;
  if (source !== "cli" || typeof cliPath !== "string" || !cliPath) return undefined;
  if (typeof cliVersion !== "string" || !cliVersion) return undefined;
  const cliStamp = "cliStamp" in parsed ? parsed.cliStamp : undefined;
  const managedVersion = "managedVersion" in parsed ? parsed.managedVersion : undefined;
  return {
    cliPath,
    cliVersion,
    ...(typeof cliStamp === "string" && cliStamp ? { cliStamp } : {}),
    ...(typeof managedVersion === "string" ? { managedVersion } : {}),
  };
}

function sameCliRecord(
  recorded: RecordedCliRuntime | undefined,
  next: RecordedCliRuntime,
  platform: NodeJS.Platform,
): boolean {
  return recorded !== undefined
    && pathsEqual(recorded.cliPath, next.cliPath, platform)
    && recorded.cliVersion === next.cliVersion
    && recorded.cliStamp === next.cliStamp
    && recorded.managedVersion === next.managedVersion;
}

// Identity of the exact executable a version was probed from. Windows reports
// dev/ino 0 for every file, so mtime, ctime and size carry the identity there
// while the full stamp still separates two files with equal timestamps.
function binaryStamp(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return undefined;
    return `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
  } catch {
    return undefined;
  }
}

// A recorded version may only stand in for a probe when it describes this
// exact file: the path alone is not enough, and a missing stamp (an older
// record) or a changed binary must be probed again.
function recordedCli(
  recorded: RecordedCliRuntime | undefined,
  file: string,
  platform: NodeJS.Platform,
): AgyCli | undefined {
  if (recorded === undefined || !pathsEqual(recorded.cliPath, file, platform)) return undefined;
  const stamp = binaryStamp(file);
  if (stamp === undefined || recorded.cliStamp !== stamp) return undefined;
  return { path: file, version: recorded.cliVersion, stamp };
}

function agyNames(platform: NodeJS.Platform): readonly string[] {
  return platform === "win32" ? ["agy.exe", "agy.cmd", "agy.bat", "agy"] : ["agy", "agy.exe"];
}

export async function findAgyCli(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  recorded?: RecordedCliRuntime,
  signal?: AbortSignal,
): Promise<AgyCli | undefined> {
  // Windows cannot execute npm's extensionless POSIX shim directly. Prefer an
  // executable first, then its batch shims, and keep looking if one candidate
  // fails the actual version probe. PATH tests use POSIX fixtures off Windows;
  // the probe therefore stays on the host platform rather than a simulated one.
  for (const name of agyNames(platform)) {
    for (const agy of findExecutablesOnPath(name, env)) {
      const known = recordedCli(recorded, agy, platform);
      if (known) return known;
      const probed = await probeAgyCli(agy, env, signal);
      if (probed) return probed;
    }
  }
  return undefined;
}

async function recordedCliRuntime(
  recorded: RecordedCliRuntime | undefined,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  signal?: AbortSignal,
): Promise<AgyCli | undefined> {
  if (recorded === undefined || !isExecutableFile(recorded.cliPath)) return undefined;
  const known = recordedCli(recorded, recorded.cliPath, platform);
  if (known) return known;
  // The recorded binary is off PATH, so a missing or stale stamp is resolved
  // by probing that exact file; a CLI that lost `acp` must not be reselected.
  return probeAgyCli(recorded.cliPath, env, signal);
}

export async function probeAgyCli(
  file: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<AgyCli | undefined> {
  const version = await probeCliVersion(file, ["acp", "--version"], env, signal);
  if (version !== undefined) return { path: file, version, stamp: binaryStamp(file) };
  if (signal?.aborted) return undefined;
  // Antigravity 1.6.1 on Windows rejects `agy acp --version` but still serves
  // the ACP subcommand: `agy acp --help` succeeds and `agy --version` reports
  // the CLI version. Accept that shape, but never a CLI whose `acp` subcommand
  // is absent — the fallback must prove ACP exists before selection.
  const help = await runCliProbe(file, ["acp", "--help"], env, signal);
  if (help === undefined) return undefined;
  const fallback = await probeCliVersion(file, ["--version"], env, signal);
  return fallback === undefined ? undefined : { path: file, version: fallback, stamp: binaryStamp(file) };
}

// Runs one probe command and returns its stdout, or undefined on any failure,
// cancellation included. `acp --version` both proves the subcommand exists and
// reports the bundled server version.
async function probeCliVersion(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const stdout = await runCliProbe(file, args, env, signal);
  if (stdout === undefined) return undefined;
  return /\d+\.\d+\.\d+/.exec(stdout)?.[0];
}

async function runCliProbe(
  file: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const launch = resolveCommandProbe(file, args);
    const probeEnv: NodeJS.ProcessEnv = env.AGY_CLI_DISABLE_AUTO_UPDATE !== undefined
      ? env
      : { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
    const { stdout } = await execFileAsync(launch.command, launch.args, {
      encoding: "utf8",
      env: probeEnv,
      timeout: CLI_VERSION_TIMEOUT_MS,
      windowsHide: true,
      windowsVerbatimArguments: process.platform === "win32" && isWindowsBatchFile(file),
      ...(signal ? { signal } : {}),
    });
    return stdout;
  } catch {
    // A broken extensionless shim must not mask a usable native CLI or .cmd.
    return undefined;
  }
}

function pathsEqual(left: string, right: string, platform: NodeJS.Platform): boolean {
  const pathApi = platform === "win32" ? path.win32 : path;
  const resolvedLeft = pathApi.resolve(left);
  const resolvedRight = pathApi.resolve(right);
  return platform === "win32"
    ? resolvedLeft.toLowerCase() === resolvedRight.toLowerCase()
    : resolvedLeft === resolvedRight;
}

function findExecutablesOnPath(name: string, env: NodeJS.ProcessEnv): string[] {
  const matches: string[] = [];
  for (const directory of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (!directory) continue;
    // PATH entries are relative to the caller's cwd, which may differ from the
    // cwd the wrapper or supervisor later uses. Persist an absolute path.
    const candidate = path.resolve(directory, name);
    if (isExecutableFile(candidate)) matches.push(candidate);
  }
  return matches;
}

function findExecutableOnPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  return findExecutablesOnPath(name, env)[0];
}

function isExecutableFile(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function readLegacyManagedVersion(home: string): string | undefined {
  const file = path.join(home, ".local", "opt", "agy-acp", "current", "install-integrity.json");
  let parsed: unknown;
  try {
    if (fs.statSync(file).size > 8 * 1024) return undefined;
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const version = "version" in parsed ? parsed.version : undefined;
  return typeof version === "string" ? version : undefined;
}

function readManagedVersion(
  home: string,
  platform: NodeJS.Platform,
  arch?: string,
  musl?: boolean,
): string | undefined {
  const managedCli = resolveManagedAgyCli({
    home,
    platform,
    ...(arch !== undefined ? { arch } : {}),
    ...(musl !== undefined ? { musl } : {}),
  });
  return managedCli?.version ?? readLegacyManagedVersion(home);
}

export function compareVersions(left: string, right: string): number {
  const parse = (value: string) => value.split(".").map(part => Number.parseInt(part, 10) || 0);
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference) return Math.sign(difference);
  }
  return 0;
}

function cliWrapperPath(stateDir: string, platform: NodeJS.Platform): string {
  return path.join(stateDir, platform === "win32" ? "agy-acp-cli.cmd" : "agy-acp-cli.sh");
}

export function isWindowsBatchFile(file: string): boolean {
  return /\.(?:cmd|bat)$/iu.test(file);
}

export function resolveCommandProbe(
  file: string,
  args: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
): DirectCommand {
  if (platform !== "win32" || !isWindowsBatchFile(file)) return { command: file, args: [...args] };
  return wrapperCommand(file, platform, args);
}

export interface LoginCommand extends DirectCommand {
  windowsVerbatimArguments: boolean;
}

export type LoginBinaryResolution =
  | { kind: "found"; binary: string }
  | { kind: "invalid-explicit"; configured: string }
  | { kind: "none" };

function expandUserPath(value: string, home: string, platform: NodeJS.Platform): string {
  if (value === "~") return home;
  if (value.startsWith("~/") || (platform === "win32" && value.startsWith("~\\"))) {
    return path.join(home, value.slice(2));
  }
  return value;
}

function resolveConfiguredLoginBinary(
  configured: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): string | undefined {
  const expanded = expandUserPath(configured, home, platform);
  if (expanded.includes("/") || expanded.includes("\\") || path.isAbsolute(expanded)) {
    return isExecutableFile(expanded) ? expanded : undefined;
  }
  return findExecutableOnPath(expanded, env);
}

// Resolve the `agy login` executable before runtime preparation. An explicit
// OMP_ACP_LOGIN_BIN must be usable instead of silently falling back.
export function resolveLoginBinary(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  preferred?: string;
} = {}): LoginBinaryResolution {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? os.homedir();
  const configured = env.OMP_ACP_LOGIN_BIN?.trim();
  if (configured) {
    const binary = resolveConfiguredLoginBinary(configured, env, platform, home);
    return binary ? { kind: "found", binary } : { kind: "invalid-explicit", configured };
  }
  const preferred = options.preferred?.trim();
  if (preferred) {
    const expanded = expandUserPath(preferred, home, platform);
    if (isExecutableFile(expanded)) return { kind: "found", binary: expanded };
  }
  for (const name of agyNames(platform)) {
    const binary = findExecutableOnPath(name, env);
    if (binary) return { kind: "found", binary };
  }
  return { kind: "none" };
}

// Resolve the `agy login` executable with the same PATH preference as CLI
// selection. Windows batch shims go through cmd.exe so spawn() never invokes a
// .cmd file directly.
export function resolveLoginCommand(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  configured = env.OMP_ACP_LOGIN_BIN?.trim(),
): LoginCommand {
  let file = configured ? expandUserPath(configured, os.homedir(), platform) : undefined;
  if (!file) {
    for (const name of agyNames(platform)) {
      file = findExecutableOnPath(name, env);
      if (file) break;
    }
  }
  if (!file) return { command: "agy", args: [...args], windowsVerbatimArguments: false };
  return {
    ...resolveCommandProbe(file, args, platform),
    windowsVerbatimArguments: platform === "win32" && isWindowsBatchFile(file),
  };
}

function wrapperCommand(file: string, platform: NodeJS.Platform, args: readonly string[] = []): DirectCommand {
  if (platform !== "win32") return { command: file, args: [...args] };
  // cmd /c tails do not follow a batch file's %% escape rule. Reject these
  // rare paths instead of silently launching a different executable path.
  if (/["%\r\n]/u.test(file)) throw new Error("Windows batch executable paths may not contain quotes, percent signs, or newlines");
  return { command: process.env.ComSpec ?? "cmd.exe", args: ["/d", "/s", "/e:on", "/v:off", "/c", `call "${file}"`, ...args] };
}

// The wrapper only launches the CLI. Credential sync happens in prepareRuntime()
// and before CLI quota probes, where GEMINI_HOME and an atomic, newer-than
// replacement are known; a shell copy here would hardcode $HOME and could
// overwrite a newer ACP token with an older CLI one.
function cliWrapperScript(agyPath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const escaped = agyPath.replace(/%/g, "%%");
    return `@echo off\r\nsetlocal\r\nset "OMP_ACP_EXTRA="\r\nif "%OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS%"=="1" set "OMP_ACP_EXTRA=--dangerously-skip-permissions"\r\nif not defined OMP_ACP_AGENT goto launch\r\nsetlocal EnableDelayedExpansion\r\nif not "!OMP_ACP_AGENT!"=="" goto launch_with_agent\r\nendlocal\r\ngoto launch\r\n:launch_with_agent\r\n"${escaped}" acp --app_data_dir=antigravity-acp --agent "!OMP_ACP_AGENT!" %OMP_ACP_EXTRA% %*\r\nexit /b %ERRORLEVEL%\r\n:launch\r\n"${escaped}" acp --app_data_dir=antigravity-acp %OMP_ACP_EXTRA% %*\r\nexit /b %ERRORLEVEL%\r\n`;
  }
  // --app_data_dir=antigravity-acp is the managed .par's own default: the CLI
  // binary would otherwise default to antigravity-cli, mixing ACP sessions
  // with personal CLI chats outside session cleanup's tracked tree.
  return `#!/bin/sh\nif [ "\${OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS:-}" = "1" ]; then\n  set -- --dangerously-skip-permissions "$@"\nfi\nif [ -n "\${OMP_ACP_AGENT:-}" ]; then\n  set -- --agent "$OMP_ACP_AGENT" "$@"\nfi\nexec '${agyPath.replace(/'/g, "'\\''")}' acp --app_data_dir=antigravity-acp "$@"\n`;
}

export function writeCliWrapper(file: string, script: string): void {
  let existing: string | undefined;
  try { existing = fs.readFileSync(file, "utf8"); } catch { /* Absent or unreadable. */ }
  if (existing === script) {
    // Repeated selection must converge on an executable wrapper even when only
    // the mode was damaged. A chmod/stat failure still fails closed here or in
    // resolveLaunchTarget rather than silently launching a non-executable file.
    if (process.platform !== "win32" && (fs.statSync(file).mode & 0o111) !== 0o111) fs.chmodSync(file, 0o755);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, script, { mode: 0o755 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function writeRuntimeSourceRecord(
  stateDir: string,
  record: { source: "cli"; cliPath: string; cliVersion: string; cliStamp?: string; managedVersion?: string },
): void {
  writeJsonAtomic(path.join(stateDir, RUNTIME_SOURCE_RECORD), { ...record, decidedAt: new Date().toISOString() });
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function sha256File(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
