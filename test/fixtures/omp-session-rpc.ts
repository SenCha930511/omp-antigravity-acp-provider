import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

interface Entry {
  type: string;
  id: string;
  message?: { role: string; content: unknown; ompAcpBoundaryId?: string; stopReason?: string };
}

interface Frame {
  type: string;
  id?: string;
  success?: boolean;
  status?: string;
  error?: { retryable?: boolean };
  data?: { sessionId?: string; sessionFile?: string; entries?: Entry[]; editorText?: string; cancelled?: boolean };
}

export interface TraceEntry {
  kind: string;
  id?: string;
  pid?: number;
  event?: string;
  sessionId?: string;
  oneOff?: boolean;
  requestId?: string;
  requiresCompaction?: boolean;
  message?: string;
  label?: string;
  hiddenSeed?: boolean;
  usage?: { contextTokens?: number; contextTokensSource?: string };
  messageId?: string;
  source?: string;
  retained?: string[];
  labels?: string[];
  history?: boolean;
  toolResult?: boolean;
  boundaryId?: string;
  boundaries?: string[];
  managed?: boolean;
}

export async function trace(state: string): Promise<TraceEntry[]> {
  const file = await fs.readFile(path.join(state, "trace.jsonl"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  return file.trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
}

function ompCommand(source: string | undefined): [string, ...string[]] {
  const bin = process.env.OMP_ACP_TEST_OMP_BIN;
  if (bin) return [bin.includes(path.sep) ? path.resolve(bin) : bin];
  return source ? ["bun", path.resolve(source, "packages/coding-agent/src/cli.ts")] : ["omp"];
}

export function ompVersion(source: string | undefined): string {
  const [command, ...args] = ompCommand(source);
  return execFileSync(command, [...args, "--version"], { encoding: "utf8" }).trim();
}

export function openOmp(home: string, state: string, source: string | undefined, env: NodeJS.ProcessEnv, resume?: string) {
  const model = "antigravity-acp-provider/gemini-3.8-flash";
  const [executable, ...args] = ompCommand(source);
  const child = spawn(executable, [
    ...args,
    "--mode", "rpc", "--no-extensions", "-e", path.resolve("test/fixtures/session-switch-extension.ts"),
    "--model", model, "--smol", model, "--thinking", "off", "--tools", "read", "--no-skills", "--no-rules",
    "--no-context-files", "--no-title", "--no-lsp", "--config", path.join(home, "config.json"),
    "--system-prompt", "OFFLINE_CONTINUITY_FIXTURE", ...(resume ? ["--resume", resume] : []),
  ], { cwd: path.join(home, "work"), stdio: ["pipe", "pipe", "pipe"], env: {
    PATH: process.env.PATH, HOME: home, XDG_STATE_HOME: path.join(home, "state"), PI_CODING_AGENT_DIR: path.join(home, "agent"),
    GEMINI_HOME: path.join(home, "gemini"), GEMINI_API_KEY: "offline-fixture", AGY_ACP_BIN: process.execPath,
    OMP_ACP_SESSION_TEST_STATE: state, OMP_ACP_SESSION_TEST_PEER: path.resolve("test/fixtures/rewind-wire-agent.mjs"),
    OMP_ACP_IDLE_TIMEOUT_MS: "2000",
    OMP_ACP_MAX_IDLE_RUNTIMES: "0", OMP_ACP_USAGE: "off", OMP_ACP_WARMUP: "off", ...env,
  } });
  const exited = once(child, "exit");
  let stderr = "";
  let serial = 0;
  const events = new Map<string, Frame>();
  child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-12_000); });
  child.stdin.on("error", error => { stderr += `\nRPC input: ${error.message}`; });
  createInterface({ input: child.stdout }).on("line", line => {
    try {
      const frame: Frame = JSON.parse(line);
      if (frame.id && (frame.type === "response" || frame.type === "prompt_result")) events.set(`${frame.type}:${frame.id}`, frame);
    } catch { /* Ignore non-RPC startup output. */ }
  });
  // The external OMP process owns idle eviction. Await observed frames or
  // process-exit records rather than simulating time in this test process.
  async function until<T>(get: () => T | undefined | Promise<T | undefined>, label: string): Promise<T> {
    const deadline = Date.now() + 10_000;
    do {
      const found = await get();
      if (found !== undefined) return found;
      if (child.exitCode !== null) break;
      await delay(20);
    } while (Date.now() < deadline);
    assert.fail(`OMP did not produce ${label}.\n${stderr}`);
  }
  async function frame(type: string, id: string, label: string) {
    const key = `${type}:${id}`;
    const result = await until(() => events.get(key), label);
    events.delete(key);
    return result;
  }
  async function command(type: string, fields: object = {}) {
    const id = String(++serial);
    child.stdin.write(`${JSON.stringify({ id, type, ...fields })}\n`);
    const result = await frame("response", id, type);
    assert.equal(result.success, true, JSON.stringify(result));
    return { ...result, id };
  }
  async function promptResult(message: string) {
    const sent = await command("prompt", { message });
    return frame("prompt_result", sent.id, message.slice(0, 40));
  }
  async function prompt(message: string) {
    const result = await promptResult(message);
    assert.equal(result.status, "completed", JSON.stringify(result));
  }
  async function assertCompaction(rows: TraceEntry[], main: string, active: string, historyPrefix: string) {
    const start = rows.findIndex(row => row.kind === "before-compact");
    const end = rows.findIndex(row => row.event === "session_compact");
    assert.ok(start >= 0 && end > start, "OMP must start and finish compaction");
    const window = rows.slice(start + 1, end);
    // Other one-off work (such as a title) is not evidence of summarization.
    // Match the host calls to their own ACP peers and require actual history.
    const requests = new Set(window.filter(row => row.kind === "stream" && row.sessionId === main && row.oneOff)
      .map(row => row.requestId));
    const sessions = window.filter(row => row.kind === "new" && row.requestId && requests.has(row.requestId));
    const prompts = rows.filter(row => row.kind === "prompt");
    assert.ok(prompts.some(row => row.labels?.some(label => label.startsWith(historyPrefix))),
      "the summary must receive the history being compacted");
    assert.ok(prompts.every(row => row.id !== active && sessions.some(peer => peer.id === row.id && peer.pid === row.pid)),
      "only fresh ACP sessions created by same-ID oneOff requests may receive summary prompts");
    const completed = window.filter(row => row.kind === "done-usage" && row.requestId && requests.has(row.requestId));
    assert.ok(completed.length > 0 && completed.every(row => sessions.some(peer =>
      peer.requestId === row.requestId && prompts.some(prompt => prompt.id === peer.id))),
      "each completed summary needs its own prompted ACP session");
    await until(async () => {
      const closed = new Set((await trace(state)).filter(row => row.kind === "peer-exit").map(row => row.pid));
      const saved: Array<{ acpSessionId: string }> = JSON.parse(await fs.readFile(path.join(state, "sessions.json"), "utf8"));
      return sessions.every(peer => closed.has(peer.pid) && !saved.some(row => row.acpSessionId === peer.id)) ? true : undefined;
    }, "summary process and checkpoint cleanup");
  }
  async function assertColdRecovery(rows: TraceEntry[], main: string, label: string, historyPrefix: string) {
    const attempts = rows.filter(row => row.kind === "stream" && row.sessionId === main && !row.oneOff);
    const overflow = rows.find(row => row.kind === "adapter-error" && row.sessionId === main && !row.oneOff && row.requiresCompaction);
    assert.ok(overflow, "the independent cold replay must exceed the history budget");
    const overflowIndex = rows.indexOf(overflow);
    const before = rows.slice(0, overflowIndex);
    const ready = before.find(row => row.kind === "new" && !row.requestId)?.id;
    assert.ok(ready && before.includes(attempts[0]), "the cold attempt must prepare a new ACP session before overflow");
    assert.ok(!before.some(row => row.kind === "prompt"), "a rejected rebuild must not send any prompts");
    assert.equal(attempts.length, 2, "only the cold attempt and its compacted retry may dispatch through MAIN");
    const retry = rows.indexOf(attempts[1]);
    await assertCompaction(rows.slice(overflowIndex + 1, retry), main, ready, historyPrefix);
    const sent = rows.slice(retry).filter(row => row.kind === "prompt");
    assert.deepEqual(sent.map(row => [row.id, row.label, row.hiddenSeed]), [[ready, label, false]],
      "the prepared session must receive only the current request, with no summary or hidden seed");
    const completed = rows.findLast(row => row.kind === "done-usage" && row.sessionId === main && !row.oneOff);
    assert.equal(completed?.usage?.contextTokensSource, "server");
    return { ready, overflow };
  }
  async function close() {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
  return { command, frame, until, prompt, promptResult, assertCompaction, assertColdRecovery, close,
    stderr: () => stderr, trace: () => trace(state) };
}
