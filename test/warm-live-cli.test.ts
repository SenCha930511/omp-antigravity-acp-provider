import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const privateMarker = "SYNTHETIC_PRIVATE_ACP_MARKER";
// Exercise the real CLI and adapter up to process launch. Block the launch even
// on a regression, and report attempts on a separate pipe, not in CLI output.
const blockSpawn = `
  import childProcess from 'node:child_process';
  import { writeSync } from 'node:fs';
  import { syncBuiltinESMExports } from 'node:module';
  const spawn = childProcess.spawn;
  childProcess.spawn = (_command, _args, options) => {
    writeSync(3, 'attempt');
    if (process.env.OFFLINE_PEER) return spawn(process.execPath, [process.env.OFFLINE_PEER], options);
    throw new Error('${privateMarker} step-54321');
  };
  syncBuiltinESMExports();`;

function cli(home: string, script: string, args: string[], peer?: string) {
  const result = spawnSync(process.execPath, ["--no-warnings", "--experimental-transform-types",
    "--import", `data:text/javascript,${encodeURIComponent(blockSpawn)}`, script, ...args], {
    stdio: ["ignore", "pipe", "pipe", "pipe"], encoding: "utf8", timeout: 8_000,
    env: { SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, NODE: process.execPath, PATH: "",
      PI_CODING_AGENT_DIR: home, OMP_ACP_TRACE: "1", OFFLINE_FAULT: peer,
      ...(peer && { OFFLINE_PEER: path.resolve("test/fixtures/warm-gate-agent.mjs") }) },
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout + result.stderr, /SYNTHETIC_PRIVATE_ACP_MARKER|step-54321/);
  return { status: result.status, out: result.stdout, err: result.stderr, spawned: result.output[3] };
}

function run(script: string, ...args: string[]) {
  const home = mkdtempSync(path.join(os.tmpdir(), "omp-test-warm-cli-"));
  try { return cli(home, script, args); } finally { rmSync(home, { recursive: true, force: true }); }
}

test("only an independently verified rewind transcript enables this server build", t => {
  const home = mkdtempSync(path.join(os.tmpdir(), "omp-test-rewind-gate-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = path.resolve("scripts/verify-warm-rewind-live.ts");
  const evidence = path.join(home, "antigravity-acp-provider", "warm-rewind-verified.json");
  const args = ["--live", "--agy", path.resolve(privateMarker)];
  for (const catalog of ["none", "neon-only"]) {
    const pass = cli(home, script, args, catalog);
    assert.equal(pass.status, 0, pass.err);
    assert.equal(pass.err, "");
    assert.deepEqual(JSON.parse(readFileSync(evidence, "utf8")), {
      version: 1, agentName: "Antigravity ACP Server", agentVersion: "1.5.32",
    });
  }
  // The peer reports success, but its final grandchild inherited the wrong
  // cut. A final answer alone or the first successful hop cannot enable it.
  const failed = cli(home, script, args, "wrong-ancestor");
  assert.equal(failed.status, 1);
  assert.deepEqual(JSON.parse(failed.err), { scenario: "chain-ancestor", result: "failed", stage: "transcript" });
  assert.equal(existsSync(evidence), false);
});

for (const fault of ["wrong-marker", "repeated"]) {
  test(`a ${fault} tool permission cannot enable rewind`, t => {
    const home = mkdtempSync(path.join(os.tmpdir(), "omp-test-permission-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    const result = cli(home, path.resolve("scripts/verify-warm-rewind-live.ts"), ["--live"], fault);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.err), { scenario: "tool", result: "failed", stage: "activity" });
    assert.equal(existsSync(path.join(home, "antigravity-acp-provider", "warm-rewind-verified.json")), false);
  });
}

for (const gate of ["fork", "rewind"]) {
  const script = path.resolve(`scripts/verify-warm-${gate}-live.ts`);
  const agy = path.resolve(privateMarker);

  test(`warm ${gate} cannot dispatch without explicit opt-in and valid arguments`, () => {
    const help = run(script, "--live", "--help", "--agy", agy);
    assert.equal(help.status, 0);
    assert.match(help.out, /--live/);
    assert.match(help.out, /quota/);
    assert.equal(help.spawned, "");
    for (const args of [["--agy", agy], ["--live", "--agy", privateMarker], [`--${privateMarker}`],
      ["--live", "--agy", agy, "--cancel-after-ms", "0"]]) {
      const refused = run(script, ...args);
      assert.equal(refused.status, 1);
      assert.equal(refused.spawned, "");
      assert.equal(refused.out, "");
      assert.match(refused.err, /--live|arguments|no ACP process was started/);
    }
  });

  test(`warm ${gate} projects launch errors to a fixed failure stage, not exception details`, () => {
    const failure = run(script, "--live", "--agy", agy);
    assert.equal(failure.spawned, "attempt");
    assert.equal(failure.status, 1);
    assert.equal(failure.out, "");
    assert.deepEqual(JSON.parse(failure.err), { scenario: gate, result: "failed", stage: "initialize" });
  });
}
