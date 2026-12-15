import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

const script = path.resolve("scripts/probe-acp-versions.mjs");
const agent = path.resolve("test/fixtures/acp-version-probe-agent.mjs");
const secret = "SYNTHETIC_PRIVATE_ACP_PROBE_MARKER";
const processOptions = { encoding: "utf8", timeout: 8_000, maxBuffer: 64 * 1024, windowsHide: true } as const;
const systemRoot = process.platform === "win32" ? process.env.SystemRoot : undefined;

function run(t: TestContext, scenario: string, timeout = 2_000) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "omp-test-acp-versions-"));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const log = path.join(scratch, "wire.ndjson");
  // Use the real stdio probe with a native Node executable on all platforms, no shell shims.
  const driver = `import { probeAcpVersions } from ${JSON.stringify(pathToFileURL(script).href)};
    console.log(JSON.stringify(await probeAcpVersions(process.execPath, process.argv.slice(1), ${timeout})));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "--eval", driver, agent, scenario, log], {
    ...processOptions,
    env: {
      SystemRoot: systemRoot, TMPDIR: scratch, TEMP: scratch, TMP: scratch,
      HOME: secret, USERPROFILE: secret, XDG_CONFIG_HOME: secret, GEMINI_HOME: secret,
      GOOGLE_API_KEY: secret, GEMINI_API_KEY: secret, GOOGLE_APPLICATION_CREDENTIALS: secret,
      HTTP_PROXY: secret, ACP_FIXTURE_SECRET: secret,
    },
  });
  assert.ifError(child.error);
  assert.doesNotMatch(child.stdout + child.stderr, new RegExp(secret));
  assert.equal(child.stderr, "");
  assert.equal(child.status, 0);
  const events = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  const [first, firstRequest, second, secondRequest] = events;
  assert.equal(events.length, 4, "exactly one request to each fresh child");
  assert.notEqual(first.pid, second.pid);
  assert.notEqual(first.home, second.home);
  assert.equal(second.previousHomeExists, false, "first child's state is gone before the second starts");
  for (const launch of [first, second]) {
    const gemini = path.join(launch.home, ".gemini");
    assert.deepEqual(launch.args, ["acp", "--disable-telemetry", "--gemini-dir", gemini, "--app-data-dir", "antigravity-acp"]);
    assert.equal(launch.gemini, gemini);
    assert.equal(launch.configIsolated, true);
    assert.equal(launch.credentialsInherited, false);
    assert.equal(launch.autoUpdateDisabled, true);
    assert.equal(existsSync(launch.home), false, "temporary state removed");
  }
  const info = { name: "omp-acp-version-probe", version: "1.0.0" };
  assert.deepEqual(firstRequest, { pid: first.pid, message: { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: 1, clientInfo: info, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  } } });
  assert.deepEqual(secondRequest, { pid: second.pid, message: { jsonrpc: "2.0", id: 1, method: "initialize", params: {
    protocolVersion: 2, info, capabilities: {},
  } } });
  return JSON.parse(child.stdout);
}

const selectedV1 = {
  requestedVersion: 1, selectedVersion: 1, status: "selected",
  capabilities: {
    sessionClose: true, sessionLoad: true, sessionResume: false, image: true, audio: false, embeddedContext: false, mcpHttp: true, authMethodCount: 1,
  },
};
const selectedV2 = {
  requestedVersion: 2, selectedVersion: 2, status: "selected",
  capabilities: {
    sessionClose: true, sessionLoad: false, sessionResume: true, image: false, audio: true, embeddedContext: true, mcpHttp: true, authMethodCount: 0,
  },
};

test("probes v1 and v2 without sending other requests or exposing secrets", t => {
  assert.deepEqual(run(t, "v2"), [selectedV1, selectedV2]);
});

test("reports a v2 request falling back to the v1 capability schema", t => {
  assert.deepEqual(run(t, "fallback"), [selectedV1, { ...selectedV1, requestedVersion: 2, status: "fallback" }]);
});

test("a v2 selection without advertised session capabilities does not imply session support", t => {
  assert.deepEqual(run(t, "no-capabilities"), [
    selectedV1,
    { ...selectedV2, capabilities: {
      sessionClose: false, sessionLoad: false, sessionResume: false, image: false, audio: false, embeddedContext: false, mcpHttp: false, authMethodCount: 0,
    } },
  ]);
});

test("cleans up an uncooperative child even after successful initialization", t => {
  assert.deepEqual(run(t, "stubborn"), [selectedV1, selectedV2]);
});

for (const [scenario, failure] of Object.entries({
  denied: { status: "rpc-error", code: -32602 },
  malformed: { status: "malformed" },
  "bad-shape": { status: "malformed" },
  "unexpected-request": { status: "malformed" },
  oversized: { status: "output-limit" },
  "early-exit": { status: "closed" },
  timeout: { status: "timeout" },
})) {
  test(`reports ${scenario} without leaking output or leaving state`, t => {
    assert.deepEqual(run(t, scenario, scenario === "timeout" ? 1_000 : undefined), [selectedV1, { requestedVersion: 2, ...failure }]);
  });
}

test("CLI requires explicit opt-in before looking for agy", () => {
  const options = { ...processOptions, env: { SystemRoot: systemRoot, PATH: "" } };
  const skipped = spawnSync(process.execPath, [script], options);
  assert.ifError(skipped.error);
  assert.equal(skipped.status, 1);
  assert.equal(skipped.stdout, "");
  assert.match(skipped.stderr, /Usage: npm run probe:acp-versions -- --probe/);
  const missing = spawnSync(process.execPath, [script, "--probe"], options);
  assert.ifError(missing.error);
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /not found on PATH/);
});
