import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [scenario, log, ...args] = process.argv.slice(2);
const secret = "SYNTHETIC_PRIVATE_ACP_PROBE_MARKER";
const home = process.env.HOME;
const previous = existsSync(log) ? JSON.parse(readFileSync(log, "utf8").split("\n")[0]) : undefined;
const record = value => appendFileSync(log, JSON.stringify(value) + "\n");
writeFileSync("test-state", secret);
record({
  pid: process.pid, home, args,
  previousHomeExists: !!previous && existsSync(previous.home),
  configIsolated: realpathSync(home) === realpathSync(process.cwd())
    && ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TMPDIR", "TMP", "TEMP"]
      .every(key => process.env[key] === home),
  credentialsInherited: ["GOOGLE_API_KEY", "GEMINI_API_KEY", "GOOGLE_APPLICATION_CREDENTIALS", "HTTP_PROXY", "ACP_FIXTURE_SECRET"]
    .some(key => process.env[key] !== undefined),
  gemini: process.env.GEMINI_HOME,
  autoUpdateDisabled: process.env.AGY_CLI_DISABLE_AUTO_UPDATE === "true",
});

const info = { name: secret, version: secret, title: secret };
const v1 = {
  protocolVersion: 1, agentInfo: info,
  agentCapabilities: {
    loadSession: true, sessionCapabilities: { close: {} }, promptCapabilities: { image: true, audio: false },
    mcpCapabilities: { http: true }, [secret]: true,
  },
  authMethods: [{ id: secret, name: secret }], _meta: { private: secret },
};
const v2 = {
  protocolVersion: 2, info,
  capabilities: {
    session: { prompt: { image: null, audio: {}, embeddedContext: {} }, mcp: { http: {} } }, [secret]: true,
  },
  authMethods: [], _meta: { private: secret },
};

const input = createInterface({ input: process.stdin });
input.on("line", line => {
  const message = JSON.parse(line);
  record({ pid: process.pid, message });
  const { id, params } = message;
  process.stderr.write(secret + "\n");
  const envelope = { jsonrpc: "2.0", id };
  if (params?.protocolVersion === 2) {
    if (["timeout", "stubborn"].includes(scenario)) {
      // Stay alive even after stdin closes; the probe must kill the child.
      const keepAlive = setInterval(() => {}, 1_000);
      setTimeout(() => clearInterval(keepAlive), 15_000).unref();
      if (scenario === "timeout") return;
    }
    if (scenario === "denied") {
      process.stdout.write(JSON.stringify({ ...envelope, error: { code: -32602, message: secret, data: { secret } } }) + "\n");
      return;
    }
    if (scenario === "malformed") {
      process.stdout.write(`not JSON: ${secret}\n`);
      return;
    }
    if (scenario === "bad-shape") {
      process.stdout.write(JSON.stringify({ ...envelope, result: { ...v2, info: undefined } }) + "\n");
      return;
    }
    if (scenario === "unexpected-request") {
      process.stdout.write(JSON.stringify({ ...envelope, method: "session/request_permission", params: { secret } }) + "\n");
      return;
    }
    if (scenario === "oversized") {
      process.stdout.write(secret.repeat(4_096));
      return;
    }
    if (scenario === "early-exit") process.exit(0);
    if (scenario === "no-capabilities") {
      process.stdout.write(JSON.stringify({ ...envelope, result: { protocolVersion: 2, info } }) + "\n");
      return;
    }
  }
  const result = params?.protocolVersion === 2 && scenario !== "fallback" ? v2 : v1;
  const response = JSON.stringify({ ...envelope, result });
  process.stdout.write(response.slice(0, 23));
  setImmediate(() => process.stdout.write(response.slice(23) + "\r\n"));
});
