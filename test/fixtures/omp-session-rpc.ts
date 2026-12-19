import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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

export function openOmp(home: string, state: string, source: string | undefined, env: NodeJS.ProcessEnv, resume?: string) {
  const model = "antigravity-acp-provider/gemini-3.8-flash";
  const executable = source ? "bun" : process.env.OMP_ACP_TEST_OMP_BIN ?? "omp";
  const child = spawn(executable, [
    ...(source ? [path.resolve(source, "packages/coding-agent/src/cli.ts")] : []),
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
  async function close() {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill("SIGKILL"), 3000);
    try { await exited; } finally { clearTimeout(timeout); }
  }
  return { command, frame, until, prompt, promptResult, close, stderr: () => stderr, trace: () => trace(state) };
}
