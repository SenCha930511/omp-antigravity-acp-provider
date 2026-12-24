import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AcpFailure } from "./acp-errors.ts";
import { isWindowsBatchFile, resolveCommandProbe } from "./runtime/launch.ts";

function createQuotaWorkingDirectory(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-antigravity-acp-quota-"));
  try { fs.chmodSync(dir, 0o700); } catch { /* Best effort on Windows. */ }
  return dir;
}

export interface SessionUsage {
  input: number; completion: number; thinking: number; cached?: number; total: number;
}

export function parseSessionUsage(text: string): SessionUsage | undefined {
  const match = text.match(/\*\*Session total:\*\*\s*([\d,]+) tokens(?:\s*\(([^)]+)\))?/);
  if (!match) return;
  const total = Number(match[1].replaceAll(",", ""));
  const counts: Record<string, number> = {};
  for (const part of (match[2] ?? "").matchAll(/(prompt|completion|thinking|cached):\s*([\d,]+)/g)) counts[part[1]] = Number(part[2].replaceAll(",", ""));
  if (![total, ...Object.values(counts)].every(n => Number.isSafeInteger(n) && n >= 0)) return;
  if (!Object.keys(counts).length && total > 0) return;
  const usage = { input: counts.prompt ?? 0, completion: counts.completion ?? 0, thinking: counts.thinking ?? 0, cached: counts.cached, total };
  if (usage.cached !== undefined && usage.cached > usage.input) return;
  if (usage.input + usage.completion + usage.thinking > usage.total) return;
  return usage;
}

export function usageDelta(before: SessionUsage, after: SessionUsage) {
  const input = after.input - before.input;
  const completion = after.completion - before.completion;
  const thinking = after.thinking - before.thinking;
  const total = after.total - before.total;
  if ([input, completion, thinking, total].some(n => n < 0)) return;
  const cacheKnown = before.cached !== undefined && after.cached !== undefined;
  const cached = cacheKnown ? after.cached! - before.cached! : undefined;
  if (cached !== undefined && (cached < 0 || cached > input)) return;
  return { inputTokens: input, outputTokens: completion + thinking, thoughtTokens: thinking,
    totalTokens: total, ...(cached !== undefined ? { cachedReadTokens: cached } : {}) };
}

export interface AntigravityQuotaSnapshot {
  at: number;
  groups: Array<{
    displayName: string;
    buckets: Array<{ window: string; remainingFraction: number; resetTime?: string }>;
  }>;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const QUOTA_GROUP = /^- \*\*(.+)\*\*$/u;
const QUOTA_BUCKET = /^ {2}- \*\*(.+?):\*\* (\d+)% remaining(?: \(resets (.+)\))?$/u;
const QUOTA_RESET = new RegExp(`^(${MONTHS.join("|")}) (\\d{1,2}), (\\d{4}), (\\d{2}):(\\d{2}) UTC$`, "u");
const UNIT_MS: Record<string, number> = { day: 86_400_000, hour: 3_600_000, minute: 60_000, second: 1_000 };
export const QUOTA_NOTICE_PREFIX = "Usage Limit Reached\n\nYou have reached your current quota for this period.";
const QUOTA_NOTICE_RESET = /^ Your limit will reset (.+)\.$/u;
const QUOTA_RELATIVE_RESET = /^in ((?:\d+ (?:day|hour|minute|second)s?(?:, )?)+)$/u;
const QUOTA_ABSOLUTE_RESET = new RegExp(`^on (${MONTHS.join("|")}) (\\d{1,2}), (\\d{4}) (\\d{2}):(\\d{2}) UTC$`, "u");
const QUOTA_BANNER_HEAD = /^⚠\s+(?:(?:agent executor error:\s*)?(?:generating and executing:\s*)?(?:transport error \([^)]*\):\s*)?)?(?:RESOURCE_EXHAUSTED \(code 429\):\s*)?(?:Individual quota reached\.|You have exhausted your capacity on this model\.|You have reached your current quota\b)/iu;
const QUOTA_BANNER_RESET = /(?:resets?\s+(in|after)\s+|limit will reset\s+)([^\n]+?)(?:\.(?:[:\s]|$)|$)/iu;
const COMPACT_DURATION = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/u;

function quotaResetDate(month: string, day: string, year: string, hours: string, minutes: string): Date | undefined {
  const monthIndex = MONTHS.indexOf(month);
  const dayNumber = Number(day), yearNumber = Number(year);
  const hourNumber = Number(hours), minuteNumber = Number(minutes);
  if (dayNumber < 1 || dayNumber > 31 || hourNumber > 23 || minuteNumber > 59) return;
  // Validate from a leap year, then apply the requested year so a valid
  // February 29 is not normalized before the component checks run.
  const date = new Date(Date.UTC(2000, monthIndex, dayNumber, hourNumber, minuteNumber));
  date.setUTCFullYear(yearNumber);
  if (date.getUTCFullYear() !== yearNumber || date.getUTCMonth() !== monthIndex || date.getUTCDate() !== dayNumber ||
    date.getUTCHours() !== hourNumber || date.getUTCMinutes() !== minuteNumber) return;
  return date;
}

function resetIso(text: string): string | undefined {
  const match = QUOTA_RESET.exec(text);
  if (!match) return undefined;
  const [, month, day, year, hours, minutes] = match;
  return quotaResetDate(month!, day!, year!, hours!, minutes!)?.toISOString();
}

export function parseUsageQuota(markdown: string, now = Date.now()): AntigravityQuotaSnapshot {
  markdown = markdown.replace(/\r\n?/gu, "\n");
  const section = /^### Quota Limits$([\s\S]*?)(?=^### |(?![\s\S]))/mu.exec(markdown)?.[1] ?? "";
  const groups: AntigravityQuotaSnapshot["groups"] = [];
  let notice: string | undefined;
  for (const line of section.split("\n")) {
    const group = QUOTA_GROUP.exec(line);
    if (group) {
      groups.push({ displayName: group[1]!, buckets: [] });
      continue;
    }
    const bucket = QUOTA_BUCKET.exec(line);
    if (bucket && groups.length) {
      const [, label, percent, reset] = bucket;
      const remainingFraction = Number(percent) / 100;
      if (!Number.isFinite(remainingFraction) || remainingFraction < 0 || remainingFraction > 1) {
        throw new AcpFailure("protocol", `Antigravity /usage reply had an invalid percentage: ${percent}%`);
      }
      const resetTime = reset ? resetIso(reset) : undefined;
      if (reset && !resetTime) throw new AcpFailure("protocol", `Antigravity /usage reply had an invalid quota reset time: ${reset}`);
      groups.at(-1)!.buckets.push({
        window: /weekly/iu.test(label!) ? "weekly" : /five hour/iu.test(label!) ? "5h" : label!,
        remainingFraction,
        ...(resetTime ? { resetTime } : {}),
      });
      continue;
    }
    if (line.startsWith("- ")) notice ??= line.slice(2);
  }
  if (!groups.length) {
    const reason = notice ?? (markdown.trim() ? `unrecognized format (${markdown.length} characters)` : "no text returned");
    throw new AcpFailure("protocol", `Antigravity /usage reply had no quota groups: ${reason}`);
  }
  return { at: now, groups };
}

export function parseCliUsageQuota(output: string, now = Date.now()): AntigravityQuotaSnapshot {
  const groups = new Map<string, AntigravityQuotaSnapshot["groups"][number]>();
  for (const raw of output.split(/\r?\n/u)) {
    const columns = raw.trim().split("\t").map(value => value.trim());
    if (columns.length < 3) continue;
    const [displayName, label, percent, reset] = columns;
    if (!displayName || !label || !/^\d+(?:\.\d+)?%$/u.test(percent ?? "")) continue;
    const value = Number(percent!.slice(0, -1));
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw new AcpFailure("protocol", `Antigravity CLI /usage returned an invalid percentage: ${percent}`);
    }
    let resetTime: string | undefined;
    if (reset) {
      resetTime = parseCliResetTime(reset);
      if (!resetTime) {
        throw new AcpFailure("protocol", `Antigravity CLI /usage returned an invalid reset time: ${reset}`);
      }
    }
    const group = groups.get(displayName) ?? { displayName, buckets: [] };
    group.buckets.push({
      window: /weekly/iu.test(label) ? "weekly" : /five hour/iu.test(label) ? "5h" : label,
      remainingFraction: value / 100,
      ...(resetTime ? { resetTime } : {}),
    });
    groups.set(displayName, group);
  }
  if (!groups.size) {
    const reason = output.trim() ? `unrecognized format (${output.length} characters)` : "no text returned";
    throw new AcpFailure("protocol", `Antigravity CLI /usage reply had no quota groups: ${reason}`);
  }
  return { at: now, groups: [...groups.values()] };
}

function parseCliResetTime(value: string): string | undefined {
  const components = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!components) return;
  const milliseconds = (components[7] ?? "0").slice(0, 3).padEnd(3, "0");
  const timestamp = Date.parse(`${value.slice(0, 19)}.${milliseconds}${components[8]}`);
  if (!Number.isFinite(timestamp)) return;
  const zone = components[8]!;
  const offsetMinutes = zone === "Z" ? 0
    : (Number(zone.slice(1, 3)) * 60 + Number(zone.slice(4, 6))) * (zone[0] === "+" ? 1 : -1);
  const calendar = new Date(timestamp + offsetMinutes * 60_000);
  if (calendar.getUTCFullYear() !== Number(components[1]) || calendar.getUTCMonth() + 1 !== Number(components[2]) ||
    calendar.getUTCDate() !== Number(components[3]) || calendar.getUTCHours() !== Number(components[4]) ||
    calendar.getUTCMinutes() !== Number(components[5]) || calendar.getUTCSeconds() !== Number(components[6])) return;
  return new Date(timestamp).toISOString();
}

export async function fetchCliQuota(cliPath: string, signal?: AbortSignal, baseEnv: NodeJS.ProcessEnv = process.env): Promise<AntigravityQuotaSnapshot> {
  const launch = resolveCommandProbe(cliPath, ["--app_data_dir=antigravity-acp", "-p", "/usage"]);
  const env: NodeJS.ProcessEnv = baseEnv.AGY_CLI_DISABLE_AUTO_UPDATE !== undefined
    ? baseEnv
    : { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  const cwd = createQuotaWorkingDirectory();
  try {
    return parseCliUsageQuota(await runWithoutTerminal(launch.command, launch.args, {
      cwd,
      env,
      timeoutMs: 30_000,
      maxBuffer: 1024 * 1024,
      windowsVerbatimArguments: process.platform === "win32" && isWindowsBatchFile(cliPath),
      signal,
    }));
  } finally {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch {}
  }
}

interface QuotaProcessOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxBuffer: number;
  windowsVerbatimArguments: boolean;
  signal?: AbortSignal;
}

const INTERACTIVE_OAUTH_PROMPT = /Authentication required\.\s*Please visit the URL to log in:|accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth\?[^\s]*\bcode_challenge=/i;

// The usage probe runs in the background of an interactive OMP session. On POSIX,
// when its agy profile has no login, `-p /usage` opens /dev/tty and waits for a
// pasted authorization code, reading the user's keystrokes meant for OMP; a
// detached child starts a new session without a controlling terminal, so that
// open fails (Bun 1.4's execFile ignores `detached`; spawn honors it in both).
// On Windows, `detached: true` sets DETACHED_PROCESS which cancels
// CREATE_NO_WINDOW and flashes a visible console window, so Windows keeps
// `detached: false` with `stdio: ["ignore", "pipe", "pipe"]` and `windowsHide: true`.
function runWithoutTerminal(command: string, args: readonly string[], options: QuotaProcessOptions): Promise<string> {
  const { cwd, env, timeoutMs, maxBuffer, windowsVerbatimArguments, signal } = options;
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  if (signal?.aborted) {
    reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
    return promise;
  }
  const child = spawn(command, args, {
    cwd,
    env,
    detached: process.platform !== "win32",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments,
  });
  let stdout = "";
  let stderr = "";
  let stdoutTail = "";
  let failure: Error | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  const detectInteractivePrompt = (previous: string, chunk: string) => {
    if (!failure && INTERACTIVE_OAUTH_PROMPT.test(previous + chunk)) {
      stop(new Error(`${command} requested interactive sign-in during quota probe`));
    }
  };
  const signalGroup = (name: NodeJS.Signals) => {
    try {
      if (process.platform === "win32" && child.pid) {
        const taskkillArgs = ["/PID", String(child.pid), "/T"];
        if (name === "SIGKILL") taskkillArgs.push("/F");
        const killer = spawn("taskkill", taskkillArgs, { stdio: "ignore", windowsHide: true });
        killer.once("error", () => {
          try { child.kill(name); } catch { /* The process tree is already gone. */ }
        });
        return;
      }
      process.kill(-child.pid!, name);
    } catch {
      try { child.kill(name); } catch { /* The process is already gone. */ }
    }
  };
  const stop = (error: Error) => {
    failure ??= error;
    if (killTimer) return;
    signalGroup("SIGTERM");
    killTimer = setTimeout(() => signalGroup("SIGKILL"), 2_000);
    killTimer.unref?.();
  };
  const timer = setTimeout(() => stop(new Error(`${command} timed out after ${timeoutMs} ms`)), timeoutMs);
  timer.unref?.();
  const onAbort = () => stop(signal?.reason instanceof Error ? signal.reason : new Error("aborted"));
  signal?.addEventListener("abort", onAbort, { once: true });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    if (failure) return;
    detectInteractivePrompt(stdoutTail, chunk);
    stdoutTail = (stdoutTail + chunk).slice(-4096);
    stdout += chunk;
    if (stdout.length > maxBuffer) stop(new Error(`${command} stdout exceeded ${maxBuffer} bytes`));
  });
  child.stderr.on("data", (chunk: string) => {
    detectInteractivePrompt(stderr, chunk);
    stderr = (stderr + chunk).slice(-4096);
  });
  child.once("error", (error) => {
    if (child.pid !== undefined) {
      stop(error);
      return;
    }
    // The process never started, so no "close" event follows.
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    reject(error);
  });
  child.once("close", (code, closeSignal) => {
    clearTimeout(timer);
    if (killTimer) {
      // The leader exited after SIGTERM; a member that ignored it must not outlive the probe.
      clearTimeout(killTimer);
      signalGroup("SIGKILL");
    }
    signal?.removeEventListener("abort", onAbort);
    if (failure) reject(failure);
    else if (code !== 0) reject(new Error(`${command} exited with ${code ?? closeSignal}: ${stderr.trim() || stdout.trim()}`.slice(0, 2000)));
    else resolve(stdout);
  });
  return promise;
}

function parseCompactDurationMs(text: string): number | undefined {
  const match = COMPACT_DURATION.exec(text.trim());
  if (!match || (!match[1] && !match[2] && !match[3] && !match[4])) return undefined;
  const ms = (Number(match[1] ?? 0) * 86_400_000)
    + (Number(match[2] ?? 0) * 3_600_000)
    + (Number(match[3] ?? 0) * 60_000)
    + (Number(match[4] ?? 0) * 1_000);
  return Number.isFinite(ms) ? ms : undefined;
}

function parseQuotaResetAt(reset: string, now: number): string | undefined {
  const trimmed = reset.trim();
  const compactMs = parseCompactDurationMs(trimmed);
  if (compactMs !== undefined) {
    const resetAt = new Date(now + compactMs);
    return Number.isFinite(resetAt.getTime()) ? resetAt.toISOString() : undefined;
  }
  const relative = QUOTA_RELATIVE_RESET.exec(trimmed)?.[1];
  if (relative) {
    let ms = 0;
    for (const [, count, unit] of relative.matchAll(/(\d+) (day|hour|minute|second)/gu)) {
      ms += Number(count) * UNIT_MS[unit!]!;
      if (!Number.isFinite(ms)) return undefined;
    }
    const resetAt = new Date(now + ms);
    return Number.isFinite(resetAt.getTime()) ? resetAt.toISOString() : undefined;
  }
  const absolute = QUOTA_ABSOLUTE_RESET.exec(trimmed);
  if (absolute) {
    const [, month, day, year, hours, minutes] = absolute;
    const resetAt = quotaResetDate(month!, day!, year!, hours!, minutes!);
    return resetAt ? resetAt.toISOString() : undefined;
  }
  return undefined;
}

export function quotaExhaustion(text: string, now = Date.now()): { resetAt?: string } | undefined {
  const notice = text.replace(/\r\n?/gu, "\n").trim();
  if (notice.startsWith(QUOTA_NOTICE_PREFIX)) {
    const suffix = notice.slice(QUOTA_NOTICE_PREFIX.length);
    if (!suffix) return {};
    const reset = QUOTA_NOTICE_RESET.exec(suffix)?.[1];
    if (!reset) return undefined;
    const resetAt = parseQuotaResetAt(reset, now);
    // The exact official notice remains quota exhaustion even when its reset
    // wording is new; never invent a timestamp or treat it as assistant output.
    return resetAt ? { resetAt } : {};
  }
  if (!notice.includes("\n") && QUOTA_BANNER_HEAD.test(notice)) {
    const match = QUOTA_BANNER_RESET.exec(notice);
    const reset = match?.[2];
    const resetAt = reset
      ? parseQuotaResetAt(reset, now) ?? (match[1] ? parseQuotaResetAt(`in ${reset}`, now) : undefined)
      : undefined;
    return resetAt ? { resetAt } : {};
  }
  return undefined;
}

// agy answers an oversized prompt with this plain-text notice as an ordinary
// end_turn reply that reports no usage.
const CONTEXT_OVERFLOW = /^The input token count exceeds the maximum number of tokens allowed \(\d+\)(?:; input token count: \d+)?\.?$/u;

export function contextOverflow(text: string): string | undefined {
  const notice = text.trim();
  return CONTEXT_OVERFLOW.test(notice) ? `Antigravity context overflow: ${notice}` : undefined;
}
