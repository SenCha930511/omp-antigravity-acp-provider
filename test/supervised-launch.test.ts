// The launch plan's spawn target must reach the owned supervisor. These cases
// are pure: no ACP session, no child process and no network.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveLaunchSpawn, resolveLaunchTarget, resolveManagedAcpCommand, writeCliWrapper, type RuntimeLaunchPlan } from "../extension/runtime/launch.ts";
import { resolveAntigravityAcpLaunch } from "../extension/runtime/acp/antigravity.ts";
import { resolveProcessSpawn, resolveSupervisorEntry } from "../extension/runtime/process.ts";

const cwd = process.cwd();

function wrapperFixture(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-supervised-launch-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const wrapper = path.join(directory, "agy-acp-cli.sh");
  fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(wrapper, 0o755);
  return wrapper;
}

function wrapperPlan(wrapper: string): RuntimeLaunchPlan {
  return {
    source: "cli",
    target: {
      kind: "wrapper",
      path: wrapper,
      sha256: createHash("sha256").update(fs.readFileSync(wrapper)).digest("hex"),
    },
    quota: { kind: "cli", cliPath: "/opt/agy" },
    installManaged: false,
    cliPath: "/opt/agy",
    cliVersion: "1.5.3",
  };
}

test("the user-bin runtime follows the same direct-or-wrapper policy", { skip: process.platform === "win32" }, () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-user-bin-"));
  const previousHome = process.env.HOME;
  const previousBin = process.env.AGY_ACP_BIN;
  try {
    const bin = path.join(home, ".local", "bin");
    fs.mkdirSync(bin, { recursive: true });
    const par = path.join(bin, "agy_acp_server.par");
    fs.writeFileSync(par, "native runtime");
    fs.chmodSync(par, 0o755);
    process.env.HOME = home;
    delete process.env.AGY_ACP_BIN;
    const launch = resolveAntigravityAcpLaunch();
    assert.equal(launch.source, "user-bin");
    assert.deepEqual(launch.args, process.platform === "linux" ? ["--uid="] : []);
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previousBin;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("Windows managed runtime selection uses the native exe, not an unrelated POSIX par", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "acp-windows-command-"));
  const root = path.join(home, ".local", "opt", "agy-acp", "current");
  try {
    fs.mkdirSync(root, { recursive: true });
    const par = path.join(root, "agy_acp_server.par");
    const exe = path.join(root, "agy_acp_server.exe");
    for (const file of [par, exe]) {
      fs.writeFileSync(file, "fixture");
      fs.chmodSync(file, 0o755);
    }
    assert.deepEqual(resolveManagedAcpCommand(home, "win32"), { command: exe, args: [] });
    fs.rmSync(exe);
    assert.equal(resolveManagedAcpCommand(home, "win32"), undefined);
    assert.deepEqual(resolveManagedAcpCommand(home, "linux"), { command: par, args: ["--uid="] });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a launch record is spawned through the supervisor", () => {
  const spawn = resolveProcessSpawn({ cwd, launch: { command: "/opt/agy-wrapper", args: ["--app_data_dir=antigravity-acp"] } });
  assert.equal(spawn.command, process.execPath);
  assert.equal(spawn.args[0], resolveSupervisorEntry());
  assert.equal(spawn.args[1], "--command");
  assert.deepEqual(spawn.args.slice(2), ["/opt/agy-wrapper", "--app_data_dir=antigravity-acp"]);
  assert.ok(fs.existsSync(resolveSupervisorEntry()), "the supervisor asset must be published");
  assert.match(resolveSupervisorEntry(), /assets[\\/]src[\\/]acp[\\/]supervisor\.mjs$/);
});

test("the supervisor kills the agent's remaining process group on exit", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-supervisor-tree-"));
  const childFile = path.join(directory, "child-pid");
  const agentCode = [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    'const child = spawn("sleep", ["30"], { stdio: "ignore" });',
    `fs.writeFileSync(${JSON.stringify(childFile)}, String(child.pid));`,
    "child.unref();",
    "process.exit(0);",
  ].join("\n");
  const child = spawn(process.execPath, [resolveSupervisorEntry(), "--command", process.execPath, "-e", agentCode], {
    // A real ACP transport keeps stdin open; /dev/null would look like a
    // closed transport and make the supervisor terminate the agent early.
    stdio: ["pipe", "ignore", "pipe"],
    timeout: 10_000,
  });
  child.stdin.on("error", () => {});
  try {
    const exit = new Promise<number | null>(resolve => child.once("exit", code => resolve(code)));
    assert.equal(await exit, 0);
    assert.equal(fs.existsSync(childFile), true, "the agent must report its child");
    const grandchild = Number(fs.readFileSync(childFile, "utf8"));
    let alive = true;
    for (let i = 0; i < 1_000 && alive; i++) {
      const stat = spawnSync("ps", ["-o", "stat=", "-p", String(grandchild)], { encoding: "utf8" }).stdout.trim();
      if (!stat || stat.startsWith("Z")) alive = false;
      else await new Promise<void>(resolve => setImmediate(resolve));
    }
    if (alive) {
      try { process.kill(grandchild, "SIGKILL"); } catch { /* already gone */ }
    }
    assert.equal(alive, false, "the agent's child must not outlive the supervisor");
  } finally {
    child.kill("SIGKILL");
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a direct command keeps fixture semantics and bypasses the supervisor", () => {
  const spawn = resolveProcessSpawn({ cwd, command: process.execPath, args: ["-e", "process.exit(0)"] });
  assert.deepEqual(spawn, { command: process.execPath, args: ["-e", "process.exit(0)"] });
});

test("a bare entry still goes through the supervisor with node resolution", () => {
  const spawn = resolveProcessSpawn({ cwd, entryPath: "/tmp/fixture-entry.mjs", args: ["--flag"] });
  assert.equal(spawn.command, process.execPath);
  assert.deepEqual(spawn.args.slice(0, 3), [resolveSupervisorEntry(), "--command", process.execPath]);
  assert.deepEqual(spawn.args.slice(3), ["/tmp/fixture-entry.mjs", "--flag"]);
});

test("plan spawning verifies the wrapper bytes before naming the spawned path", (t) => {
  const wrapper = wrapperFixture(t);
  const plan = wrapperPlan(wrapper);
  assert.deepEqual(resolveLaunchTarget(plan), { command: wrapper, args: [] });

  fs.writeFileSync(wrapper, "#!/bin/sh\necho tampered\n");
  assert.throws(() => resolveLaunchTarget(plan), /changed after selection/);

  const executable = wrapperFixture(t);
  const fresh = wrapperPlan(executable);
  if (process.platform !== "win32") {
    fs.chmodSync(executable, 0o644);
    assert.throws(() => resolveLaunchTarget(fresh), /not executable/);
  }
  fs.rmSync(executable, { force: true });
  assert.throws(() => resolveLaunchTarget(fresh), /missing/);
});

test("the direct spawn form keeps the Windows command-processor wrapper", (t) => {
  const wrapper = wrapperFixture(t);
  const plan = wrapperPlan(wrapper);
  assert.deepEqual(resolveLaunchSpawn(plan, "linux"), { command: wrapper, args: [] });
  const winSpawn = resolveLaunchSpawn(plan, "win32");
  assert.equal(winSpawn.command, process.env.ComSpec ?? "cmd.exe");
  assert.deepEqual(winSpawn.args, ["/d", "/s", "/e:on", "/v:off", "/c", `call "${wrapper}"`]);
});

test("direct Windows CLI plans pass args through the supervisor without a cmd.exe wrapper", () => {
  const plan: RuntimeLaunchPlan = {
    source: "cli",
    target: { kind: "direct", value: { command: "C:\\Program Files\\agy\\agy.exe", args: ["acp", "--app_data_dir=antigravity-acp"] } },
    quota: { kind: "cli", cliPath: "C:\\Program Files\\agy\\agy.exe" },
    installManaged: false,
    cliPath: "C:\\Program Files\\agy\\agy.exe",
    cliVersion: "1.5.28",
  };
  assert.deepEqual(resolveLaunchTarget(plan), {
    command: "C:\\Program Files\\agy\\agy.exe",
    args: ["acp", "--app_data_dir=antigravity-acp"],
  });
  assert.deepEqual(resolveLaunchTarget(plan, { autoApproveProcess: true }), {
    command: "C:\\Program Files\\agy\\agy.exe",
    args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
  });
  assert.deepEqual(resolveLaunchSpawn(plan, "win32", { autoApproveProcess: true }), {
    command: "C:\\Program Files\\agy\\agy.exe",
    args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
  });
  const supervised = resolveProcessSpawn({ cwd, launch: resolveLaunchTarget(plan, { autoApproveProcess: true }) });
  assert.deepEqual(supervised.args.slice(2), [
    "C:\\Program Files\\agy\\agy.exe",
    "acp",
    "--app_data_dir=antigravity-acp",
    "--dangerously-skip-permissions",
  ]);
});

test("a plan without a spawn target fails closed", () => {
  const pending: RuntimeLaunchPlan = { source: "managed", quota: { kind: "none" }, installManaged: true };
  assert.throws(() => resolveLaunchTarget(pending), /No ACP runtime is installed/);
});

test("repeated selection repairs lost execute bits on an identical wrapper", { skip: process.platform === "win32" }, (t) => {
  const wrapper = wrapperFixture(t);
  const script = fs.readFileSync(wrapper, "utf8");
  const plan = wrapperPlan(wrapper);
  fs.chmodSync(wrapper, 0o644);
  assert.throws(() => resolveLaunchTarget(plan), /not executable/);

  writeCliWrapper(wrapper, script);
  assert.equal(fs.readFileSync(wrapper, "utf8"), script, "repair must not rewrite the bytes");
  assert.equal(fs.statSync(wrapper).mode & 0o111, 0o111, "the wrapper must become executable");
  assert.deepEqual(resolveLaunchTarget(plan), { command: wrapper, args: [] });

  writeCliWrapper(wrapper, script);
  assert.deepEqual(resolveLaunchTarget(plan), { command: wrapper, args: [] }, "repeated selection is idempotent");
});

test("supervisor exits promptly on spawn ENOENT without waiting for agent grace period", { skip: process.platform === "win32" }, async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "acp-supervisor-enoent-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const missing = path.join(directory, "missing-agy-binary");
  const started = Date.now();
  const child = spawn(process.execPath, [resolveSupervisorEntry(), "--command", missing], {
    stdio: ["pipe", "ignore", "pipe"],
    timeout: 5_000,
  });
  child.stdin.on("error", () => {});
  const code = await new Promise<number | null>(resolve => child.once("exit", exitCode => resolve(exitCode)));
  const elapsedMs = Date.now() - started;
  assert.notEqual(code, 0);
  assert.ok(elapsedMs < 400, `expected prompt ENOENT exit (<400ms), got ${elapsedMs}ms`);
});
