// Offline regression for managed runtime readiness.
//
// The adapter decides installation from the launch plan alone. A stale wrapper
// left in AGY_ACP_BIN by a previous selection is an environment artifact: it
// must not look like an external runtime and must not suppress installation.
// Managed means the Google-manifest agy CLI; the legacy .par stays an explicit
// fallback when the managed CLI cannot be used. Every case here uses fixture
// homes and stub installers; nothing downloads, spawns ACP or touches the real
// user home.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveAntigravityAcpLaunch } from "../extension/runtime/acp/antigravity.ts";
import { managedAgyCliPlatformKey, isMuslLinux } from "../extension/runtime/agy-cli.ts";
import { resolveRuntimeLaunchPlan } from "../extension/runtime/launch.ts";
import { prepareManagedRuntime } from "../extension/runtime/managed.ts";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "acp-managed-runtime-"));
const home = path.join(work, "home");
const bin = path.join(work, "bin");
fs.mkdirSync(bin, { recursive: true });

const platform = process.platform;
const musl = isMuslLinux();
const managedArgs = platform === "linux" ? ["--uid="] : [];
const managedCliArgs = ["acp", "--app_data_dir=antigravity-acp"];
const managedCliRoot = path.join(home, ".local", "opt", "agy-cli");
const legacyRoot = path.join(home, ".local", "opt", "agy-acp", "current");

function managedCliBinary(version = "1.6.2"): string {
  return path.join(managedCliRoot, "versions", version, platform === "win32" ? "agy.exe" : "agy");
}

function installManagedCliFixture(version = "1.6.2"): void {
  const binary = managedCliBinary(version);
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  const body = `#!/bin/sh\necho ${version}\n`;
  fs.writeFileSync(binary, body);
  fs.chmodSync(binary, 0o755);
  fs.writeFileSync(path.join(managedCliRoot, "install.json"), JSON.stringify({
    version,
    platform: managedAgyCliPlatformKey(platform, process.arch, musl),
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}/cli.tar.gz`,
    sha512: "0".repeat(128),
    binaryBytes: Buffer.byteLength(body),
    binarySha512: createHash("sha512").update(body).digest("hex"),
    installedAt: "2026-01-01T00:00:00.000Z",
    checkedAt: "2026-01-01T00:00:00.000Z",
  }));
}

function removeManagedCliFixture(): void {
  fs.rmSync(path.join(home, ".local", "opt", "agy-cli"), { recursive: true, force: true });
}

function legacyBinary(): string {
  return path.join(legacyRoot, "agy_acp_server.par");
}

function installLegacyFixture(): void {
  fs.mkdirSync(legacyRoot, { recursive: true });
  fs.writeFileSync(legacyBinary(), "#!/bin/sh\nexit 0\n");
  fs.chmodSync(legacyBinary(), 0o755);
}

function removeLegacyFixture(): void {
  fs.rmSync(path.join(home, ".local", "opt", "agy-acp"), { recursive: true, force: true });
}

function freshStateDir(): string {
  return fs.mkdtempSync(path.join(work, "state-"));
}
function wrapperPath(stateDir: string): string {
  return path.join(stateDir, platform === "win32" ? "agy-acp-cli.cmd" : "agy-acp-cli.sh");
}
// A wrapper this adapter generated in an earlier selection, left behind in the
// environment OMP hands the extension.
function staleWrapper(stateDir: string): string {
  const wrapper = wrapperPath(stateDir);
  fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  fs.chmodSync(wrapper, 0o755);
  fs.writeFileSync(path.join(stateDir, "acp-runtime-source.json"), JSON.stringify({
    source: "cli",
    cliPath: path.join(work, "missing-agy"),
    cliVersion: "9.9.9",
  }));
  return wrapper;
}
function emptyPathEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PATH: `${bin}${path.delimiter}/usr/bin:/bin`, ...extra };
}
function prepareOptions(install: (onProgress?: (message: string) => void) => Promise<void>) {
  return { home, platform, musl, env: emptyPathEnv(), install };
}

const envBefore = JSON.stringify(process.env);

try {
  // A fresh managed-auto plan has no spawn target and asks for installation.
  {
    removeManagedCliFixture();
    removeLegacyFixture();
    const stateDir = freshStateDir();
    const env = emptyPathEnv();
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env, home, platform, musl });
    assert.equal(plan.source, "managed");
    assert.equal(plan.installManaged, true);
    assert.equal(plan.target, undefined);
    let installs = 0;
    const prepared = await prepareManagedRuntime(plan, prepareOptions(async () => {
      installs += 1;
      installManagedCliFixture();
    }));
    assert.equal(installs, 1, "a fresh managed-auto plan must install once");
    assert.equal(prepared.source, "managed");
    assert.equal(prepared.cliVersion, "1.6.2");
    assert.equal(prepared.managedVersion, "1.6.2");
    assert.deepEqual(prepared.target, {
      kind: "direct",
      value: { command: managedCliBinary(), args: managedCliArgs },
    });
    assert.deepEqual(prepared.quota, { kind: "cli", cliPath: managedCliBinary() });
    assert.equal(env.AGY_ACP_BIN, undefined, "plan resolution must not write AGY_ACP_BIN");
  }

  // Regression: a stale adapter wrapper in AGY_ACP_BIN with no usable CLI and
  // no managed runtime must still install. The plan carries the intent.
  {
    removeManagedCliFixture();
    removeLegacyFixture();
    const stateDir = freshStateDir();
    const wrapper = staleWrapper(stateDir);
    const env = emptyPathEnv({ AGY_ACP_BIN: wrapper });
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env, home, platform, musl });
    assert.equal(plan.source, "managed");
    assert.equal(plan.installManaged, true);
    assert.equal(plan.target, undefined, "nothing is spawnable before the install");
    let installs = 0;
    const prepared = await prepareManagedRuntime(plan, {
      ...prepareOptions(async () => {
        installs += 1;
        installManagedCliFixture();
      }),
      env,
    });
    assert.equal(installs, 1, "a stale wrapper must not suppress the managed install");
    assert.deepEqual(prepared.target, {
      kind: "direct",
      value: { command: managedCliBinary(), args: managedCliArgs },
    });
    assert.equal(env.AGY_ACP_BIN, wrapper, "the caller's environment must stay untouched");
  }

  // Regression on the real installer decision: with AGY_ACP_BIN naming the
  // adapter's own stale wrapper, managed intent still reaches the installer.
  {
    removeManagedCliFixture();
    removeLegacyFixture();
    const stateDir = freshStateDir();
    const wrapper = staleWrapper(stateDir);
    const previous = process.env.AGY_ACP_BIN;
    const previousGeminiHome = process.env.GEMINI_HOME;
    process.env.AGY_ACP_BIN = wrapper;
    process.env.GEMINI_HOME = path.join(work, "gemini-home");
    try {
      // The stale wrapper really is what environment discovery would report.
      assert.equal(resolveAntigravityAcpLaunch().source, "env");
      const plan = await resolveRuntimeLaunchPlan(stateDir, { env: emptyPathEnv({ AGY_ACP_BIN: wrapper }), home, platform, musl });
      assert.equal(plan.source, "managed");
      assert.equal(plan.installManaged, true);
      let installed = 0;
      const prepared = await prepareManagedRuntime(plan, prepareOptions(async () => {
        installed += 1;
        installManagedCliFixture();
      }));
      assert.equal(installed, 1, "managed intent must install even when AGY_ACP_BIN names the adapter wrapper");
      assert.deepEqual(prepared.target, {
        kind: "direct",
        value: { command: managedCliBinary(), args: managedCliArgs },
      });
    } finally {
      if (previous === undefined) delete process.env.AGY_ACP_BIN;
      else process.env.AGY_ACP_BIN = previous;
      if (previousGeminiHome === undefined) delete process.env.GEMINI_HOME;
      else process.env.GEMINI_HOME = previousGeminiHome;
    }
  }

  // An explicit non-wrapper AGY_ACP_BIN stays authoritative and never installs.
  {
    removeManagedCliFixture();
    removeLegacyFixture();
    const stateDir = freshStateDir();
    const env = emptyPathEnv({ AGY_ACP_BIN: "/opt/custom-agy" });
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env, home, platform, musl });
    assert.equal(plan.source, "env");
    assert.equal(plan.installManaged, false);
    let installs = 0;
    const prepared = await prepareManagedRuntime(plan, { install: async () => { installs += 1; } });
    assert.equal(installs, 0, "an externally pinned runtime must never trigger an install");
    assert.equal(prepared, plan);
  }

  // A managed CLI that is already installed still delegates to the managed
  // update/integrity check; the installer itself decides whether work is needed.
  {
    installManagedCliFixture();
    removeLegacyFixture();
    const stateDir = freshStateDir();
    const wrapper = staleWrapper(stateDir);
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env: emptyPathEnv({ AGY_ACP_BIN: wrapper }), home, platform, musl });
    assert.equal(plan.source, "managed");
    assert.equal(plan.installManaged, true);
    assert.ok(plan.target);
    let installs = 0;
    const prepared = await prepareManagedRuntime(plan, prepareOptions(async () => { installs += 1; }));
    assert.equal(installs, 1, "managed readiness must reach the update/integrity check");
    assert.deepEqual(prepared.target, plan.target);
    assert.deepEqual(prepared.quota, { kind: "cli", cliPath: managedCliBinary() });
  }

  // Auto falls back to an installed legacy .par when the managed CLI cannot be
  // installed or probed.
  {
    removeManagedCliFixture();
    installLegacyFixture();
    const stateDir = freshStateDir();
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env: emptyPathEnv(), home, platform, musl });
    assert.equal(plan.source, "managed");
    assert.equal(plan.installManaged, true);
    assert.equal(plan.target, undefined);
    const prepared = await prepareManagedRuntime(plan, prepareOptions(async () => {
      throw new Error("synthetic managed CLI install failure");
    }));
    assert.equal(prepared.source, "managed-acp");
    assert.equal(prepared.installManaged, false);
    assert.deepEqual(prepared.target, {
      kind: "direct",
      value: { command: legacyBinary(), args: managedArgs },
    });
    assert.deepEqual(prepared.quota, { kind: "acp", value: { command: legacyBinary(), args: managedArgs } });
  }

  // A pinned legacy managed-acp plan never installs and is returned unchanged.
  {
    installLegacyFixture();
    const stateDir = freshStateDir();
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ runtimeSource: "managed-acp" }));
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env: emptyPathEnv(), home, platform, musl });
    assert.equal(plan.source, "managed-acp");
    assert.equal(plan.installManaged, false);
    let installs = 0;
    const prepared = await prepareManagedRuntime(plan, { install: async () => { installs += 1; } });
    assert.equal(installs, 0);
    assert.equal(prepared, plan);
  }

  // An install that leaves nothing behind fails closed with the documented hint.
  {
    removeManagedCliFixture();
    removeLegacyFixture();
    const stateDir = freshStateDir();
    const plan = await resolveRuntimeLaunchPlan(stateDir, { env: emptyPathEnv(), home, platform, musl });
    assert.equal(plan.installManaged, true);
    await assert.rejects(
      prepareManagedRuntime(plan, prepareOptions(async () => {})),
      /still missing after installation/,
    );
  }

  // Readiness never mutates the shared environment.
  assert.equal(JSON.stringify(process.env), envBefore, "managed readiness must not mutate process.env");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}

console.log("managed-runtime: managed CLI install, stale-wrapper, pinned, fallback and fail-closed cases passed");
