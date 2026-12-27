import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  MIN_CLI_BRIDGE_AGENT_VERSION,
  OMP_ACP_BRIDGE_AGENT,
  ensureBridgeAgent,
  withBridgeAgent,
  withCliGeminiDir,
} from "../extension/runtime/bridge-agent.ts";
import { resolveLaunchSpawn, resolveRuntimeLaunchPlan, type DirectCommand, type RuntimeLaunchPlan } from "../extension/runtime/launch.ts";

async function fixture(): Promise<{ root: string; gemini: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bridge-agent-test-"));
  const gemini = path.join(root, "gemini");
  await fs.mkdir(gemini, { recursive: true });
  return { root, gemini };
}

function cliPlan(overrides: Partial<RuntimeLaunchPlan> = {}): RuntimeLaunchPlan {
  return {
    source: "cli",
    target: { kind: "direct", value: { command: "/fixture/agy", args: ["acp"] } },
    quota: { kind: "none" },
    installManaged: false,
    cliVersion: "1.5.31",
    ...overrides,
  };
}

function bridgeAgentFile(gemini: string): string {
  return path.join(gemini, "config", "agents", `${OMP_ACP_BRIDGE_AGENT}.md`);
}

test("ensureBridgeAgent writes the tool-less agent under GEMINI_HOME", async () => {
  const { root, gemini } = await fixture();
  try {
    const env = { GEMINI_HOME: gemini };
    const name = ensureBridgeAgent(env);
    assert.equal(name, OMP_ACP_BRIDGE_AGENT);
    const file = bridgeAgentFile(gemini);
    const text = await fs.readFile(file, "utf8");
    assert.match(text, /^---\nname: omp-acp-bridge\n/);
    assert.match(text, /^description: OMP host-provided system prompt and tools \(omp-antigravity-acp-provider\)\.$/m);
    assert.match(text, /^mainAgent: true$/m);
    assert.match(text, /^subagent: false$/m);
    assert.match(text, /^tools: \[\]$/m);
    assert.match(text, /^inheritMcp: true$/m);
    assert.match(text, /^inheritCustomizations: false$/m);
    assert.match(text, /^excludeDefaultComponents: true$/m);
    assert.ok(text.endsWith("---\n"));
    if (process.platform !== "win32") {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
      assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
    }
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ensureBridgeAgent replaces stale content and uses the default gemini home", async () => {
  const { root } = await fixture();
  try {
    const env = { HOME: root, USERPROFILE: root };
    const file = path.join(root, ".gemini", "config", "agents", `${OMP_ACP_BRIDGE_AGENT}.md`);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "stale", { mode: 0o600 });
    ensureBridgeAgent(env);
    const text = await fs.readFile(file, "utf8");
    assert.match(text, /^tools: \[\]$/m);
    assert.match(text, /^inheritMcp: true$/m);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("withBridgeAgent adds --agent only for a CLI plan with native tools disabled", async () => {
  const { root, gemini } = await fixture();
  try {
    const env = { GEMINI_HOME: gemini };
    const target: DirectCommand = { command: "/fixture/agy", args: ["acp"] };
    const launch = withBridgeAgent(cliPlan(), target, "disabled", env);
    assert.deepEqual(launch, { command: "/fixture/agy", args: ["acp", "--agent", "omp-acp-bridge"] });
    assert.deepEqual(target.args, ["acp"], "the resolved target must not be mutated");
    assert.match(await fs.readFile(bridgeAgentFile(gemini), "utf8"), /^tools: \[\]$/m);

    assert.equal(withBridgeAgent(cliPlan({ source: "managed-acp" }), target, "disabled", env), target);
    assert.equal(withBridgeAgent(cliPlan({ source: "env" }), target, "disabled", env), target);
    assert.deepEqual(
      withBridgeAgent(cliPlan({ source: "managed" }), target, "disabled", env),
      { command: "/fixture/agy", args: ["acp", "--agent", "omp-acp-bridge"] },
    );
    assert.equal(withBridgeAgent(cliPlan(), target, "prefer", env), target);
    assert.equal(withBridgeAgent(cliPlan(), target, "search", env), target);
    assert.equal(withBridgeAgent(cliPlan(), target, undefined, env), target);
    assert.equal(withBridgeAgent(cliPlan({ cliVersion: "1.5.29" }), target, "disabled", env), target);
    assert.equal(withBridgeAgent(cliPlan({ cliVersion: undefined }), target, "disabled", env), target);
    assert.deepEqual(
      withBridgeAgent(cliPlan({ cliVersion: MIN_CLI_BRIDGE_AGENT_VERSION }), target, "disabled", env),
      { command: "/fixture/agy", args: ["acp", "--agent", "omp-acp-bridge"] },
    );
    const existing: DirectCommand = { command: "/fixture/agy", args: ["acp", "--agent", "custom"] };
    assert.equal(withBridgeAgent(cliPlan(), existing, "disabled", env), existing);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("withCliGeminiDir passes --gemini-dir from GEMINI_HOME on CLI launches", async () => {
  const { root, gemini } = await fixture();
  try {
    const env = { GEMINI_HOME: gemini };
    const target: DirectCommand = { command: "/fixture/agy", args: ["acp"] };
    const launch = withCliGeminiDir(cliPlan(), target, env);
    assert.deepEqual(launch, { command: "/fixture/agy", args: ["acp", "--gemini-dir", gemini] });
    assert.deepEqual(target.args, ["acp"], "the resolved target must not be mutated");
    assert.deepEqual(
      withCliGeminiDir(cliPlan({ source: "managed" }), target, env),
      { command: "/fixture/agy", args: ["acp", "--gemini-dir", gemini] },
    );
    assert.equal(withCliGeminiDir(cliPlan({ source: "managed-acp" }), target, env), target);
    assert.equal(withCliGeminiDir(cliPlan({ source: "env" }), target, env), target);
    assert.equal(withCliGeminiDir(cliPlan(), target, {}), target);
    assert.equal(withCliGeminiDir(cliPlan(), target, { GEMINI_HOME: "   " }), target);
    assert.deepEqual(
      withCliGeminiDir(cliPlan(), target, { GEMINI_HOME: "relative-gemini" }),
      { command: "/fixture/agy", args: ["acp", "--gemini-dir", path.resolve("relative-gemini")] },
      "agy rejects a relative --gemini-dir, so the flag is always absolute",
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("OMP_ACP_AGENT takes precedence over the bridge agent and direct launches forward it", async () => {
  const { root, gemini } = await fixture();
  try {
    const env = { GEMINI_HOME: gemini, OMP_ACP_AGENT: "code-reviewer" };
    const direct: DirectCommand = { command: "/fixture/agy.exe", args: ["acp"] };
    assert.deepEqual(
      withBridgeAgent(cliPlan(), direct, "disabled", env),
      { command: "/fixture/agy.exe", args: ["acp", "--agent", "code-reviewer"] },
    );
    assert.deepEqual(
      withBridgeAgent(cliPlan(), direct, "prefer", env),
      { command: "/fixture/agy.exe", args: ["acp", "--agent", "code-reviewer"] },
    );
    const wrapperPlan = cliPlan({ target: { kind: "wrapper", path: "/fixture/agy-acp-cli.sh", sha256: "0".repeat(64) } });
    const wrapperTarget: DirectCommand = { command: "/fixture/agy-acp-cli.sh", args: [] };
    assert.equal(withBridgeAgent(wrapperPlan, wrapperTarget, "disabled", env), wrapperTarget);
    const empty = withBridgeAgent(cliPlan(), direct, "disabled", { GEMINI_HOME: gemini, OMP_ACP_AGENT: "" });
    assert.deepEqual(empty, { command: "/fixture/agy.exe", args: ["acp", "--agent", "omp-acp-bridge"] });
    const explicit: DirectCommand = { command: "/fixture/agy.exe", args: ["acp", "--agent=explicit"] };
    assert.equal(withBridgeAgent(cliPlan(), explicit, "disabled", env), explicit);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("OMP_ACP_AGENT wrapper launch forwards one agent flag without the bridge", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-bridge-wrapper-"));
  try {
    const bin = path.join(root, "bin");
    const stateDir = path.join(root, "state");
    const argvFile = path.join(root, "argv");
    await fs.mkdir(bin, { recursive: true });
    await fs.mkdir(stateDir, { recursive: true });
    const agy = path.join(bin, "agy");
    await fs.writeFile(agy, `#!/bin/sh\nif [ "$1" = "acp" ] && [ "$2" = "--version" ]; then echo 9.9.9; exit 0; fi\nprintf '%s\\n' "$@" > '${argvFile}'\n`);
    await fs.chmod(agy, 0o755);
    const env = { PATH: `${bin}${path.delimiter}/usr/bin:/bin`, OMP_ACP_AGENT: "code-reviewer" };
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env, home: root, platform: "darwin" });
    assert.equal(plan.source, "cli");
    const target = resolveLaunchSpawn(plan);
    assert.equal(withBridgeAgent(plan, target, "disabled", env), target);
    const result = spawnSync(target.command, [...target.args, "--fixture-argument"], { env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual((await fs.readFile(argvFile, "utf8")).trimEnd().split("\n"),
      ["acp", "--app_data_dir=antigravity-acp", "--agent", "code-reviewer", "--fixture-argument"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("ensureBridgeAgent repairs loose file and directory modes", async t => {
  if (process.platform === "win32") {
    t.skip("POSIX file modes");
    return;
  }
  const { root, gemini } = await fixture();
  try {
    const env = { GEMINI_HOME: gemini };
    const file = bridgeAgentFile(gemini);
    ensureBridgeAgent(env);
    await fs.chmod(file, 0o644);
    await fs.chmod(path.dirname(file), 0o755);
    ensureBridgeAgent(env);
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
    assert.equal((await fs.stat(path.dirname(file))).mode & 0o777, 0o700);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("withBridgeAgent leaves no agent file when the mode does not need it", async () => {
  const { root, gemini } = await fixture();
  try {
    const env = { GEMINI_HOME: gemini };
    const target: DirectCommand = { command: "/fixture/agy", args: ["acp"] };
    withBridgeAgent(cliPlan({ source: "managed-acp" }), target, "disabled", env);
    withBridgeAgent(cliPlan({ source: "managed" }), target, "prefer", env);
    withBridgeAgent(cliPlan(), target, "prefer", env);
    withBridgeAgent(cliPlan({ cliVersion: "1.5.29" }), target, "disabled", env);
    withBridgeAgent(cliPlan({ cliVersion: undefined }), target, "disabled", env);
    await assert.rejects(fs.access(bridgeAgentFile(gemini)));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
