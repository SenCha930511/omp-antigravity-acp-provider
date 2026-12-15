import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_FRAME_BYTES = 64 * 1024;
const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);

function initialize(requestedVersion) {
  const info = { name: "omp-acp-version-probe", version: "1.0.0" };
  const params = requestedVersion === 1
    ? { protocolVersion: 1, clientInfo: info, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } }
    : { protocolVersion: 2, info, capabilities: {} };
  return JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params }) + "\n";
}

function summarize(requestedVersion, frame) {
  const malformed = { status: "malformed" };
  let message;
  try {
    message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame));
  } catch {
    return malformed;
  }
  if (!isRecord(message) || message.jsonrpc !== "2.0" || message.id !== 1 || Object.hasOwn(message, "method")
    || Object.hasOwn(message, "result") === Object.hasOwn(message, "error")) return malformed;
  if (Object.hasOwn(message, "error")) {
    const { error } = message;
    return isRecord(error) && Number.isSafeInteger(error.code) && typeof error.message === "string"
      ? { status: "rpc-error", code: error.code }
      : malformed;
  }
  const { result } = message;
  const selectedVersion = result?.protocolVersion;
  if (!isRecord(result) || !Number.isInteger(selectedVersion) || selectedVersion < 0 || selectedVersion > 65535) return malformed;
  if (selectedVersion !== 1 && !(selectedVersion === 2 && requestedVersion === 2)) {
    return { status: "unexpected-version", selectedVersion };
  }

  // A downgrade is encoded using the selected version's fields, not the requested version's.
  const v2 = selectedVersion === 2;
  const caps = v2 ? result.capabilities : result.agentCapabilities;
  if (caps !== undefined && !isRecord(caps)) return malformed;
  if (v2 && (!isRecord(result.info) || typeof result.info.name !== "string" || typeof result.info.version !== "string")) return malformed;
  if (result.authMethods !== undefined && !Array.isArray(result.authMethods)) return malformed;

  const session = v2 ? caps?.session : caps?.sessionCapabilities;
  const prompt = v2 ? session?.prompt : caps?.promptCapabilities;
  const mcp = v2 ? session?.mcp : caps?.mcpCapabilities;
  const supports = v2 ? isRecord : value => value === true;
  // Fixed labels and typed values only: names, auth details and extension data are not safe to echo.
  return {
    status: selectedVersion === requestedVersion ? "selected" : "fallback",
    selectedVersion,
    capabilities: {
      sessionClose: v2 ? isRecord(session) : isRecord(session?.close),
      sessionLoad: !v2 && caps?.loadSession === true,
      sessionResume: v2 ? isRecord(session) : isRecord(session?.resume),
      image: supports(prompt?.image),
      audio: supports(prompt?.audio),
      embeddedContext: supports(prompt?.embeddedContext),
      mcpHttp: supports(mcp?.http),
      authMethodCount: result.authMethods?.length ?? 0,
    },
  };
}

function isolatedEnv(home, gemini) {
  const windows = process.platform === "win32";
  const systemRoot = windows ? (process.env.SystemRoot || "C:\\Windows") : undefined;
  return {
    PATH: windows ? path.join(systemRoot, "System32") : "/usr/bin:/bin:/usr/sbin:/sbin",
    SystemRoot: systemRoot,
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home, XDG_CACHE_HOME: home,
    TMPDIR: home, TEMP: home, TMP: home, GEMINI_HOME: gemini,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

export function killTree(child) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.on("error", () => {});
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

async function probe(command, args, requestedVersion, timeoutMs) {
  const home = await mkdtemp(path.resolve(os.tmpdir(), "omp-acp-versions-"));
  try {
    const gemini = path.join(home, ".gemini");
    const child = spawn(command, [...args, "acp", "--disable-telemetry", "--gemini-dir", gemini, "--app-data-dir", "antigravity-acp"], {
      cwd: home, env: isolatedEnv(home, gemini), stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
      detached: process.platform !== "win32",
    });
    const closed = new Promise(resolve => child.once("close", () => resolve(true)));
    let reply;
    try {
      reply = await new Promise(resolve => {
        const finish = result => {
          clearTimeout(deadline);
          child.stdout.removeListener("data", onData);
          resolve(result);
        };
        const chunks = [];
        let size = 0;
        const onData = chunk => {
          const newline = chunk.indexOf(10);
          const part = newline < 0 ? chunk : chunk.subarray(0, newline);
          size += part.length;
          if (size > MAX_FRAME_BYTES) return finish({ status: "output-limit" });
          chunks.push(part);
          if (newline >= 0) finish(summarize(requestedVersion, Buffer.concat(chunks, size)));
        };
        const deadline = setTimeout(() => finish({ status: "timeout" }), timeoutMs);
        child.stdout.on("data", onData);
        child.stdout.on("error", () => finish({ status: "io-error" }));
        // An early child exit can break stdin; stdout or close determines the outcome.
        child.stdin.on("error", () => {});
        child.on("error", () => finish({ status: "launch-failed" }));
        child.once("close", () => finish({ status: size ? "malformed" : "closed" }));
        child.stdin.write(initialize(requestedVersion));
      });
    } finally {
      child.stdin.end();
      child.stdout.destroy();
      const kill = setTimeout(() => killTree(child), 250);
      const cleanupGraceMs = process.platform === "win32" ? 5_000 : 1_500;
      let deadline;
      const stopped = await Promise.race([closed, new Promise(resolve => { deadline = setTimeout(resolve, cleanupGraceMs, false); })]);
      clearTimeout(kill);
      clearTimeout(deadline);
      if (!stopped) {
        child.stdin.destroy();
        child.unref();
        reply = { status: "cleanup-failed" };
      }
    }
    return { requestedVersion, ...reply };
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function probeAcpVersions(command, args = [], timeoutMs = 12_000) {
  return [await probe(command, args, 1, timeoutMs), await probe(command, args, 2, timeoutMs)];
}

function isTrustedPathEntry(directory) {
  if (!path.isAbsolute(directory)) return false;
  const parts = path.resolve(directory).split(path.sep).filter(Boolean).map(part => part.toLowerCase());
  return !parts.includes("node_modules");
}

export async function findAgy() {
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  for (const directory of (process.env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    if (!isTrustedPathEntry(directory)) continue;
    const candidate = path.resolve(directory, name);
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      // Resolve symlinks so an impostor cannot hide behind a trusted directory.
      if (!isTrustedPathEntry(await realpath(candidate))) continue;
      return candidate;
    } catch {
      // Continue searching if this PATH entry has no executable.
    }
  }
}

export { isTrustedPathEntry };

const entry = process.argv[1] && await realpath(process.argv[1]).catch(() => undefined);
if (entry && path.basename(entry) === "probe-acp-versions.mjs" && entry === await realpath(fileURLToPath(import.meta.url))) {
  try {
    if (process.argv.length !== 3 || process.argv[2] !== "--probe") {
      console.error("Usage: npm run probe:acp-versions -- --probe");
      process.exitCode = 1;
    } else {
      const agy = await findAgy();
      if (!agy) {
        console.error("The official agy executable (agy.exe on Windows) was not found on PATH.");
        process.exitCode = 1;
      } else {
        const report = await probeAcpVersions(agy);
        console.log(JSON.stringify(report, null, 2));
        if (report.some(({ status }) => status !== "selected" && status !== "fallback")) process.exitCode = 1;
      }
    }
  } catch {
    console.error("Could not run the isolated ACP probe or clean up its temporary files.");
    process.exitCode = 1;
  }
}
