// Offline test of the ACP launch plan: a usable agy CLI wins, a broken or
// missing CLI falls back to managed, an explicit non-wrapper AGY_ACP_BIN wins,
// and runtimeSource can pin cli or managed. Every plan carries its exact spawn
// target, so spawning never depends on later AGY_ACP_BIN state. Everything runs
// against stub binaries and fixture homes; no network, no real agy, no ACP
// session.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { managedAgyCliPlatformKey } from "../extension/runtime/agy-cli.ts";
import {
  inspectRuntimeLaunchPlan,
  quotaSourceForPlan,
  resolveAcpPermissionProfile,
  resolveLaunchSpawn,
  resolveLaunchTarget,
  resolveManagedAcpCommand,
  resolveRuntimeLaunchPlan,
  type LaunchOptions,
  type RuntimeLaunchPlan,
} from "../extension/runtime/launch.ts";

const work = fs.mkdtempSync(path.join(os.tmpdir(), "acp-runtime-source-"));
try {
const bin = path.join(work, "bin");
const home = path.join(work, "home");
fs.mkdirSync(bin, { recursive: true });

function stubAgy(script: string, directory = bin): string {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "agy");
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function stubAgyExe(script: string, directory = bin): string {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "agy.exe");
  fs.writeFileSync(file, `#!/bin/sh\n${script}\n`);
  fs.chmodSync(file, 0o755);
  return file;
}

function stubAgyCmd(version = "9.9.9", directory = bin): string {
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "agy.cmd");
  const script = process.platform === "win32"
    ? `@echo off\r\nif "%~1"=="acp" if "%~2"=="--version" echo ${version}\r\nexit /b 0\r\n`
    : `#!/bin/sh\necho ${version}\n`;
  fs.writeFileSync(file, script);
  fs.chmodSync(file, 0o755);
  return file;
}

function removeAgy(): void {
  fs.rmSync(path.join(bin, "agy"), { force: true });
  fs.rmSync(path.join(bin, "agy.exe"), { force: true });
  fs.rmSync(path.join(bin, "agy.cmd"), { force: true });
  fs.rmSync(path.join(bin, "agy.bat"), { force: true });
}

function setManagedVersion(version: string): void {
  const current = path.join(home, ".local", "opt", "agy-acp", "current");
  fs.mkdirSync(current, { recursive: true });
  fs.writeFileSync(path.join(current, "install-integrity.json"), JSON.stringify({ version }));
  const binary = path.join(current, "agy_acp_server.par");
  fs.writeFileSync(binary, "fixture managed binary");
  fs.chmodSync(binary, 0o755);
}

function removeLegacyManaged(): void {
  fs.rmSync(path.join(home, ".local", "opt", "agy-acp"), { recursive: true, force: true });
}

function managedBinary(): string {
  return path.join(home, ".local", "opt", "agy-acp", "current", "agy_acp_server.par");
}

function managedCliBinary(version = "1.6.2"): string {
  return path.join(home, ".local", "opt", "agy-cli", "versions", version, "agy");
}

function setManagedCliVersion(version: string, script = `echo ${version}`): void {
  const root = path.join(home, ".local", "opt", "agy-cli");
  const directory = path.join(root, "versions", version);
  fs.mkdirSync(directory, { recursive: true });
  const binary = path.join(directory, "agy");
  const body = `#!/bin/sh\n${script}\n`;
  fs.writeFileSync(binary, body);
  fs.chmodSync(binary, 0o755);
  fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({
    version,
    platform: managedAgyCliPlatformKey("darwin", process.arch, false),
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}/cli_mac_arm64.tar.gz`,
    sha512: "0".repeat(128),
    binaryBytes: Buffer.byteLength(body),
    binarySha512: createHash("sha512").update(body).digest("hex"),
    installedAt: "2026-01-01T00:00:00.000Z",
    checkedAt: "2026-01-01T00:00:00.000Z",
  }));
}

function removeManagedCli(): void {
  fs.rmSync(path.join(home, ".local", "opt", "agy-cli"), { recursive: true, force: true });
}

function freshStateDir(): string {
  const stateDir = path.join(work, `state-${Math.random().toString(36).slice(2)}`);
  fs.mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

function freshEnv(): NodeJS.ProcessEnv {
  return { PATH: `${bin}${path.delimiter}/usr/bin:/bin` };
}

function setRuntimeSource(stateDir: string, runtimeSource: string): void {
  fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ runtimeSource }));
}

function wrapperPath(stateDir: string, platform: NodeJS.Platform = "darwin"): string {
  return path.join(stateDir, platform === "win32" ? "agy-acp-cli.cmd" : "agy-acp-cli.sh");
}

function recordPath(stateDir: string): string {
  return path.join(stateDir, "acp-runtime-source.json");
}

function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function planFor(stateDir: string, options: LaunchOptions): Promise<RuntimeLaunchPlan> {
  return resolveRuntimeLaunchPlan(stateDir, { home, platform: "darwin", ...options });
}

function inspectFor(stateDir: string, options: LaunchOptions): Promise<RuntimeLaunchPlan> {
  return inspectRuntimeLaunchPlan(stateDir, { home, platform: "darwin", ...options });
}

function assertPlanUntouched(stateDir: string, env: NodeJS.ProcessEnv, label: string): void {
  assert.equal(env.AGY_ACP_BIN, undefined, `${label}: AGY_ACP_BIN must stay unset`);
  assert.equal(fs.existsSync(wrapperPath(stateDir)), false, `${label}: no wrapper may be written`);
  assert.equal(fs.existsSync(recordPath(stateDir)), false, `${label}: no record may be written`);
}

// An explicit AGY_ACP_BIN always wins and nothing is written.
{
  const env = freshEnv();
  env.AGY_ACP_BIN = "/opt/custom-agy";
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "env");
  assert.equal(plan.installManaged, false);
  assert.deepEqual(plan.target, { kind: "direct", value: { command: "/opt/custom-agy", args: [] } });
  assert.deepEqual(plan.quota, { kind: "acp", value: { command: "/opt/custom-agy", args: [] } });
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "acp", command: "/opt/custom-agy", args: [] });
  assert.equal(env.AGY_ACP_BIN, "/opt/custom-agy");
  assert.equal(fs.existsSync(wrapperPath(stateDir)), false);
  assert.equal(fs.existsSync(recordPath(stateDir)), false);
}

// A relative PATH entry is resolved to an absolute executable path before it
// is persisted in the wrapper or the runtime selection record.
{
  stubAgy(`if [ "$1" = "acp" ] && [ "$2" = "--version" ]; then
  echo 9.9.9
  exit 0
fi
exit 0`);
  const relativeBin = path.relative(process.cwd(), bin);
  const env = { PATH: `${relativeBin}${path.delimiter}/usr/bin:/bin` };
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.deepEqual(plan.quota, { kind: "cli", cliPath: path.join(bin, "agy") });
  const record = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8"));
  assert.equal(record.cliPath, path.join(bin, "agy"));
  const script = fs.readFileSync(wrapperPath(stateDir), "utf8");
  assert.ok(script.includes(`exec '${path.join(bin, "agy")}' acp`));
}

// A working CLI takes over through a generated executable wrapper, records the
// decision, and exposes the wrapper as the only CLI spawn target.
{
  const argvRecord = path.join(work, "agy-argv.txt");
  stubAgy(`if [ "$1" = "acp" ] && [ "$2" = "--version" ]; then\n  echo 9.9.9\n  exit 0\nfi\nprintf '%s\\n' "$@" > '${argvRecord}'`);
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.cliVersion, "9.9.9");
  assert.equal(plan.managedVersion, "1.4.5");
  assert.equal(plan.installManaged, false);
  const wrapper = wrapperPath(stateDir);
  assert.deepEqual(plan.target, { kind: "wrapper", path: wrapper, sha256: sha256(wrapper) });
  assert.deepEqual(plan.quota, { kind: "cli", cliPath: path.join(bin, "agy") });
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: path.join(bin, "agy") });
  assert.equal(env.AGY_ACP_BIN, undefined);
  const script = fs.readFileSync(wrapper, "utf8");
  assert.ok(script.startsWith("#!/bin/sh\n"));
  assert.ok(script.includes(`exec '${path.join(bin, "agy")}' acp --app_data_dir=antigravity-acp "$@"`));
  // Token sync belongs to prepareRuntime(), which honors GEMINI_HOME and
  // replaces the target atomically; the wrapper must not copy credentials.
  assert.doesNotMatch(script, /antigravity-oauth-token/);
  assert.doesNotMatch(script, /\$HOME/);
  fs.accessSync(wrapper, fs.constants.X_OK);
  const record = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8"));
  assert.equal(record.source, "cli");
  assert.equal(record.cliVersion, "9.9.9");
  assert.equal(record.cliPath, path.join(bin, "agy"));
  assert.equal(typeof record.decidedAt, "string");

  const repeated = await planFor(stateDir, { env });
  assert.equal(repeated.source, "cli");
  assert.equal(repeated.cliVersion, "9.9.9");
  assert.equal(repeated.managedVersion, "1.4.5");
  assert.deepEqual(repeated.target, plan.target);
  assert.equal(resolveAcpPermissionProfile(repeated, "yolo").wireMode, "default");
  assert.equal(resolveAcpPermissionProfile(repeated, "yolo").autoApproveProcess, true);

  for (const agent of [undefined, "", "code-reviewer", "agent with spaces"]) {
    for (const marker of ["1", "0", undefined, ""]) {
      const childEnv = freshEnv();
      if (agent !== undefined) childEnv.OMP_ACP_AGENT = agent;
      if (marker !== undefined) childEnv.OMP_ACP_DANGEROUSLY_SKIP_PERMISSIONS = marker;
      fs.rmSync(argvRecord, { force: true });
      const launch = resolveLaunchSpawn(plan);
      assert.equal(launch.command, wrapper);
      assert.deepEqual(launch.args, []);
      const result = spawnSync(launch.command, [...launch.args, "--fixture-argument"], { env: childEnv, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      const argv = fs.readFileSync(argvRecord, "utf8").trimEnd().split("\n");
      const expected = ["acp", "--app_data_dir=antigravity-acp"];
      if (agent) expected.push("--agent", agent);
      if (marker === "1") expected.push("--dangerously-skip-permissions");
      expected.push("--fixture-argument");
      assert.deepEqual(argv, expected,
        `argv with agent ${JSON.stringify(agent)} and marker ${JSON.stringify(marker)}`);
    }
  }

  // The wrapper bytes are pinned: any replacement fails before spawning.
  fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  assert.throws(() => resolveLaunchSpawn(plan), /changed after selection/);
  fs.rmSync(wrapper);
  assert.throws(() => resolveLaunchSpawn(plan), /missing/);
  const restored = await planFor(stateDir, { env });
  assert.equal(restored.source, "cli");
  fs.chmodSync(wrapper, 0o644);
  assert.throws(() => resolveLaunchSpawn(restored), /not executable/);
  fs.chmodSync(wrapper, 0o755);
  assert.equal(resolveLaunchSpawn(restored).command, wrapper);
}

// A record-write failure falls back to managed without selecting CLI.
{
  stubAgy("echo 9.9.9");
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  fs.mkdirSync(recordPath(stateDir));
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.equal(plan.cliVersion, "1.4.5");
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: managedCliBinary("1.4.5") });
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// A working CLI is preferred even when managed is newer or equal.
for (const version of ["1.4.5", "1.0.0"]) {
  stubAgy(`echo ${version}`);
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.cliVersion, version);
  assert.equal(plan.target?.kind, "wrapper");
  assert.equal(plan.target?.kind === "wrapper" ? plan.target.path : undefined, wrapperPath(stateDir));
  assert.equal(fs.existsSync(wrapperPath(stateDir)), true);
}

// A missing managed record still prefers a working CLI.
{
  stubAgy("echo 2.0.0");
  fs.rmSync(path.join(home, ".local"), { recursive: true, force: true });
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.managedVersion, undefined);
}

// A CLI without any usable version probe is never selected.
for (const script of ["exit 1", "echo prerelease"]) {
  stubAgy(script);
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.equal(plan.cliVersion, "1.4.5");
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// Antigravity 1.6.1 rejects `agy acp --version` but serves ACP: the fallback
// verifies `acp --help` and takes the top-level `--version`. The old
// `acp --version` path still wins first when it works.
{
  removeAgy();
  stubAgy(`case "$1 $2" in
  "acp --version") echo "acp: unknown option --version" >&2; exit 2 ;;
  "acp --help") exit 0 ;;
  "--version ") echo "agy 1.6.1" ;;
esac`);
  setManagedCliVersion("1.0.0");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.cliVersion, "1.6.1");
  assert.equal(plan.managedVersion, "1.0.0");
  assert.equal(env.AGY_ACP_BIN, undefined);
  const script = fs.readFileSync(wrapperPath(stateDir), "utf8");
  assert.match(script, /acp --app_data_dir=antigravity-acp/);
}

// `acp --help` failing proves the CLI has no ACP subcommand even though the
// top-level `--version` reports a valid version: never selected.
{
  removeAgy();
  stubAgy(`case "$1 $2" in
  "acp --version") exit 2 ;;
  "acp --help") echo "unknown command acp" >&2; exit 1 ;;
  "--version ") echo "agy 1.6.1" ;;
esac`);
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assertPlanUntouched(stateDir, env, "acp-less CLI with valid top-level version");
}

// A fallback whose top-level `--version` fails or prints no semver is
// rejected even when `acp --help` succeeds.
for (const versionProbe of [`exit 1`, `echo prerelease`]) {
  removeAgy();
  stubAgy(`case "$1 $2" in
  "acp --version") exit 2 ;;
  "acp --help") exit 0 ;;
  "--version ") ${versionProbe} ;;
esac`);
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assertPlanUntouched(stateDir, env, `unparseable fallback version (${versionProbe})`);
}

// A pre-aborted signal cancels the whole probe including the fallback, so an
// aborting caller never selects the CLI through the new path.
{
  removeAgy();
  stubAgy(`case "$1 $2" in
  "acp --version") exit 2 ;;
  "acp --help") exit 0 ;;
  "--version ") echo "agy 1.6.1" ;;
esac`);
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const controller = new AbortController();
  controller.abort();
  const plan = await planFor(stateDir, { env, signal: controller.signal });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.equal(plan.target, undefined);
  assertPlanUntouched(stateDir, env, "aborted probe");
}

// No CLI on PATH keeps the managed agy CLI.
{
  removeAgy();
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.equal(plan.cliVersion, "1.4.5");
  assert.equal(plan.managedVersion, "1.4.5");
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// A pinned CLI source wins over a newer managed runtime.
{
  stubAgy("echo 1.0.0");
  setManagedCliVersion("9.9.9");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "cli");
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.installManaged, false);
  assert.equal(plan.target?.kind === "wrapper" ? plan.target.path : undefined, wrapperPath(stateDir));
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// A pinned CLI source fails instead of downloading managed.
{
  removeAgy();
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "cli");
  await assert.rejects(planFor(stateDir, { env }), /runtimeSource is "cli".*no usable agy CLI/);
  assert.equal(env.AGY_ACP_BIN, undefined);
  assert.equal(fs.existsSync(wrapperPath(stateDir)), false);
}

// A pinned managed source uses the managed agy CLI even when the CLI exists.
{
  stubAgy("echo 9.9.9");
  setManagedCliVersion("1.6.2");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed");
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.managedVersion, "1.6.2");
  assert.equal(plan.cliVersion, "1.6.2");
  assert.equal(plan.cliPath, managedCliBinary("1.6.2"));
  assert.equal(plan.installManaged, false);
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.6.2"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: managedCliBinary("1.6.2") });
  assert.equal(resolveAcpPermissionProfile(plan, "yolo").wireMode, "default");
  assert.equal(resolveAcpPermissionProfile(plan, "yolo").autoApproveProcess, true);
  assert.deepEqual(resolveLaunchTarget(plan, { autoApproveProcess: true }), {
    command: managedCliBinary("1.6.2"),
    args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
  });
  assert.equal(env.AGY_ACP_BIN, undefined);
  assert.equal(fs.existsSync(wrapperPath(stateDir)), false);
}

// A pinned managed source fails instead of downloading it.
{
  stubAgy("echo 9.9.9");
  fs.rmSync(path.join(home, ".local"), { recursive: true, force: true });
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed");
  await assert.rejects(planFor(stateDir, { env }), /runtimeSource is "managed".*managed agy CLI is missing/);
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// A pinned managed source keeps existing users working by falling back to the
// legacy managed .par when the managed CLI is not installed.
{
  stubAgy("echo 9.9.9");
  removeManagedCli();
  setManagedVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed");
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed-acp");
  assert.equal(plan.installManaged, false);
  assert.equal(plan.managedVersion, "1.4.5");
  assert.deepEqual(plan.target, { kind: "direct", value: { command: managedBinary(), args: [] } });
}

// A tampered managed CLI is rejected by its recorded SHA-512 before any probe
// executes it, in both pinned and auto modes.
{
  removeAgy();
  const marker = path.join(work, "tampered-managed-ran");
  setManagedCliVersion("1.6.2", `echo 1.6.2\n${"#".repeat(512)}`);
  const binary = managedCliBinary("1.6.2");
  const original = fs.readFileSync(binary, "utf8");
  const tamperedPrefix = `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`;
  const tampered = tamperedPrefix + "#".repeat(Buffer.byteLength(original) - Buffer.byteLength(tamperedPrefix) - 1) + "\n";
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
  fs.writeFileSync(binary, tampered);
  fs.chmodSync(binary, 0o755);

  const env = freshEnv();
  const pinnedState = freshStateDir();
  setRuntimeSource(pinnedState, "managed");
  await assert.rejects(planFor(pinnedState, { env }), /managed agy CLI failed integrity verification/);
  assert.equal(fs.existsSync(marker), false, "a pinned managed plan must not execute an unverified binary");

  const autoState = freshStateDir();
  const autoPlan = await planFor(autoState, { env });
  assert.equal(autoPlan.source, "managed");
  assert.equal(autoPlan.installManaged, true);
  assert.equal(autoPlan.target, undefined);
  assert.equal(fs.existsSync(marker), false, "an auto plan must not execute an unverified binary before repair");
}

// A pinned managed source rejects an installed but unusable managed CLI.
{
  stubAgy("echo 9.9.9");
  removeManagedCli();
  setManagedCliVersion("1.6.2", "exit 1");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed");
  await assert.rejects(planFor(stateDir, { env }), /runtimeSource is "managed".*managed agy CLI is unusable/);
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// A pinned managed-acp source selects the legacy .par runtime without using the CLI.
{
  stubAgy("echo 9.9.9");
  setManagedCliVersion("1.6.2");
  setManagedVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed-acp");
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed-acp");
  assert.equal(plan.managedVersion, "1.4.5");
  assert.equal(plan.installManaged, false);
  assert.deepEqual(plan.target, { kind: "direct", value: { command: managedBinary(), args: [] } });
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "acp", command: managedBinary(), args: [] });
  assert.equal(env.AGY_ACP_BIN, undefined);
  assert.equal(fs.existsSync(wrapperPath(stateDir)), false);
}

// A pinned managed-acp source fails instead of downloading the legacy runtime.
{
  stubAgy("echo 9.9.9");
  removeLegacyManaged();
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed-acp");
  await assert.rejects(planFor(stateDir, { env }), /runtimeSource is "managed-acp".*legacy managed ACP runtime is missing/);
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// An explicit non-wrapper AGY_ACP_BIN remains authoritative.
{
  stubAgy("echo 9.9.9");
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  env.AGY_ACP_BIN = "/opt/custom-agy";
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed");
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "env");
  assert.deepEqual(plan.target, { kind: "direct", value: { command: "/opt/custom-agy", args: [] } });
  assert.equal(env.AGY_ACP_BIN, "/opt/custom-agy");
}

// An invalid pinned source fails closed instead of selecting automatically.
{
  stubAgy("echo 9.9.9");
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "runtime");
  await assert.rejects(planFor(stateDir, { env }), /runtimeSource must be "auto", "cli", "managed", or "managed-acp"/);
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// Automatic CLI selection keeps quota on the same CLI wrapper as inference.
{
  stubAgy("echo 3.0.0");
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: path.join(bin, "agy") });
  assert.equal(plan.target?.kind === "wrapper" ? plan.target.path : undefined, wrapperPath(stateDir));
  const legacyHome = path.join(work, "legacy-command-home");
  const legacyCurrent = path.join(legacyHome, ".local", "opt", "agy-acp", "current");
  fs.mkdirSync(legacyCurrent, { recursive: true });
  const legacyCommand = path.join(legacyCurrent, "agy_acp_server.par");
  fs.writeFileSync(legacyCommand, "fixture");
  fs.chmodSync(legacyCommand, 0o755);
  assert.deepEqual(resolveManagedAcpCommand(legacyHome, "linux"), { command: legacyCommand, args: ["--uid="] });
  const explicit = { ...env, AGY_ACP_BIN: "/opt/custom-quota-bin" };
  const explicitPlan = await planFor(stateDir, { env: explicit });
  assert.equal(explicitPlan.source, "env");
  assert.deepEqual(quotaSourceForPlan(explicitPlan), { kind: "acp", command: "/opt/custom-quota-bin", args: [] });
  assert.equal(explicit.AGY_ACP_BIN, "/opt/custom-quota-bin");
}

// Native Windows agy.exe launches directly without generating agy-acp-cli.cmd
// or wrapping through cmd.exe. The agy.exe stub is a POSIX sh script, so the
// win32 path is simulated off-Windows.
if (process.platform !== "win32") {
  removeAgy();
  const probeEnvFile = path.join(work, "probe-env");
  const cliExe = stubAgyExe(`printf '%s\\n' "\${AGY_CLI_DISABLE_AUTO_UPDATE:-}" > '${probeEnvFile}'\necho 9.9.9`);
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env, platform: "win32" });
  assert.equal(plan.source, "cli");
  assert.equal(plan.cliVersion, "9.9.9");
  assert.equal(fs.readFileSync(probeEnvFile, "utf8").trim(), "true", "CLI version probe disables agy auto-updater by default");
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: cliExe, args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.equal(fs.existsSync(wrapperPath(stateDir, "win32")), false, "native agy.exe must not write agy-acp-cli.cmd");
  assert.equal(env.AGY_ACP_BIN, undefined);
  assert.deepEqual(resolveLaunchTarget(plan), { command: cliExe, args: ["acp", "--app_data_dir=antigravity-acp"] });
  assert.deepEqual(resolveLaunchTarget(plan, { autoApproveProcess: true }), {
    command: cliExe,
    args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
  });
  // Direct native .exe spawns without cmd.exe indirection on Windows.
  assert.deepEqual(resolveLaunchSpawn(plan, "win32"), {
    command: cliExe,
    args: ["acp", "--app_data_dir=antigravity-acp"],
  });
  assert.deepEqual(resolveLaunchSpawn(plan, "win32", { autoApproveProcess: true }), {
    command: cliExe,
    args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
  });
  const repeated = await planFor(stateDir, { env, platform: "win32" });
  assert.equal(repeated.source, "cli");
  assert.deepEqual(repeated.target, plan.target);
  assert.equal(env.AGY_ACP_BIN, undefined);

  // An explicit caller AGY_CLI_DISABLE_AUTO_UPDATE value is preserved during probing.
  const explicitStateDir = freshStateDir();
  await planFor(explicitStateDir, { env: { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "false" }, platform: "win32" });
  assert.equal(fs.readFileSync(probeEnvFile, "utf8").trim(), "false");

  // A stale AGY_ACP_BIN pointing to an older agy-acp-cli.cmd (any casing) is
  // still recognized as this adapter's wrapper and upgrades to direct agy.exe.
  const mixedCaseWrapper = wrapperPath(stateDir, "win32").replace(/agy-acp-cli\.cmd$/u, "AGY-ACP-CLI.CMD");
  const recovered = await planFor(stateDir, { env: { ...env, AGY_ACP_BIN: mixedCaseWrapper }, platform: "win32" });
  assert.equal(recovered.source, "cli", "wrapper identity must be case-insensitive on Windows");
  assert.equal(recovered.cliPath, cliExe);
  assert.deepEqual(recovered.target, plan.target);
}

// Windows PATH discovery must find npm-style .cmd shims, not only a POSIX
// shim or a native .exe. Batch shims keep the verified .cmd wrapper so
// cmd.exe never splits `--app_data_dir=antigravity-acp`.
{
  removeAgy();
  const cli = stubAgyCmd("1.5.8");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env, platform: "win32" });
  assert.equal(plan.source, "cli", "agy.cmd on PATH must be eligible on Windows");
  assert.equal(plan.cliPath, cli);
  assert.equal(plan.cliVersion, "1.5.8");
  const wrapper = wrapperPath(stateDir, "win32");
  assert.deepEqual(plan.target, { kind: "wrapper", path: wrapper, sha256: sha256(wrapper) });
  assert.equal(env.AGY_ACP_BIN, undefined);
  const script = fs.readFileSync(wrapper, "utf8");
  assert.match(script, /^@echo off\r\n/);
  assert.match(script, /acp --app_data_dir=antigravity-acp/);
  assert.match(script, /if not defined OMP_ACP_AGENT goto launch\r\nsetlocal EnableDelayedExpansion\r\nif not "!OMP_ACP_AGENT!"=="" goto launch_with_agent\r\nendlocal\r\ngoto launch\r\n:launch_with_agent\r\n/);
  assert.match(script, /--agent "!OMP_ACP_AGENT!" %OMP_ACP_EXTRA% %\*\r\n/);
  assert.doesNotMatch(script, /%OMP_ACP_AGENT%/);
  assert.doesNotMatch(script, /if defined[^\r\n]*\(/);
  // No credential copy: an unconditional `copy /y` here could replace a newer
  // ACP token with an older CLI one and ignores GEMINI_HOME.
  assert.doesNotMatch(script, /antigravity-oauth-token/);
  assert.doesNotMatch(script, /copy \/y/);
  assert.doesNotMatch(script, /USERPROFILE/);
  const winSpawn = resolveLaunchSpawn(plan, "win32");
  assert.equal(winSpawn.command, process.env.ComSpec ?? "cmd.exe");
  assert.deepEqual(winSpawn.args, ["/d", "/s", "/e:on", "/v:off", "/c", `call "${wrapper}"`]);
  assert.deepEqual(resolveLaunchSpawn(plan, "linux"), { command: wrapper, args: [] });

  // Batch wrapper paths with parentheses must not break batch syntax.
  const parenBin = path.join(work, "Program Files (x86)", "bin");
  stubAgyCmd("1.5.8", parenBin);
  const parenStateDir = freshStateDir();
  const parenPlan = await planFor(parenStateDir, { env: { PATH: `${parenBin}${path.delimiter}/usr/bin:/bin` }, platform: "win32" });
  assert.equal(parenPlan.source, "cli");
  const parenScript = fs.readFileSync(wrapperPath(parenStateDir, "win32"), "utf8");
  assert.match(parenScript, /Program Files \(x86\)/);
  assert.doesNotMatch(parenScript, /if defined[^\r\n]*\(/);

  // An identical wrapper path with different casing is still this adapter's
  // stale wrapper on Windows, not an external override that pins stale state.
  const mixedCaseWrapper = wrapper.replace(/agy-acp-cli\.cmd$/u, "AGY-ACP-CLI.CMD");
  const mixedCaseEnv = { ...env, AGY_ACP_BIN: mixedCaseWrapper };
  const recovered = await planFor(stateDir, { env: mixedCaseEnv, platform: "win32" });
  assert.equal(recovered.source, "cli", "wrapper identity must be case-insensitive on Windows");
  assert.equal(recovered.cliPath, cli);
}

// A wrapper already named by AGY_ACP_BIN is the adapter's own decision, not a
// user override, so an in-place upgrade re-detects the CLI profile.
{
  stubAgy("echo 1.5.3");
  setManagedCliVersion("1.4.5");
  const stateDir = freshStateDir();
  const wrapper = wrapperPath(stateDir);
  fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  const env = freshEnv();
  env.AGY_ACP_BIN = wrapper;
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.cliVersion, "1.5.3");
  assert.deepEqual(plan.target, { kind: "wrapper", path: wrapper, sha256: sha256(wrapper) });
  assert.equal(env.AGY_ACP_BIN, wrapper);
  assert.equal(resolveAcpPermissionProfile(plan, "yolo").autoApproveProcess, true);
  assert.equal(resolveAcpPermissionProfile(plan, "auto_edit").wireMode, "accept-edits");
}

// A stale wrapper in AGY_ACP_BIN with an unusable record falls back to managed
// without touching the environment.
{
  removeAgy();
  setManagedCliVersion("1.4.5");
  const stateDir = freshStateDir();
  const wrapper = wrapperPath(stateDir);
  fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(recordPath(stateDir), JSON.stringify({
    source: "cli",
    cliPath: path.join(work, "missing-agy"),
    cliVersion: "9.9.9",
  }));
  const env = { PATH: "/usr/bin:/bin", AGY_ACP_BIN: wrapper };
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.equal(env.AGY_ACP_BIN, wrapper);
}

// The adapter wrapper prefers a recorded executable CLI and refreshes the wrapper.
{
  removeAgy();
  const recorded = path.join(work, "recorded-agy");
  fs.writeFileSync(recorded, "#!/bin/sh\necho 9.9.9\n");
  fs.chmodSync(recorded, 0o755);
  const stateDir = freshStateDir();
  const wrapper = wrapperPath(stateDir);
  fs.writeFileSync(recordPath(stateDir), JSON.stringify({
    source: "cli",
    cliPath: recorded,
    cliVersion: "9.9.9",
  }));
  const env = { PATH: "/usr/bin:/bin", AGY_ACP_BIN: wrapper };
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.equal(plan.cliPath, recorded);
  assert.deepEqual(plan.target, { kind: "wrapper", path: wrapper, sha256: sha256(wrapper) });
  assert.equal(env.AGY_ACP_BIN, wrapper);
  assert.equal(fs.existsSync(wrapper), true);
}

// Unparseable or mistyped external records are rejected at the boundary and
// never trusted as a CLI selection.
{
  removeAgy();
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const invalid = [
    "not json",
    "[]",
    "\"cli\"",
    "null",
    JSON.stringify({ source: "managed" }),
    JSON.stringify({ source: "cli", cliPath: 42, cliVersion: "9.9.9" }),
    JSON.stringify({ source: "cli", cliPath: path.join(work, "recorded-agy") }),
    JSON.stringify({ source: "cli", cliPath: "", cliVersion: "9.9.9" }),
  ];
  for (const payload of invalid) {
    const stateDir = freshStateDir();
    const wrapper = wrapperPath(stateDir);
    fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
    fs.writeFileSync(recordPath(stateDir), payload);
    const plan = await planFor(stateDir, { env: { ...env, AGY_ACP_BIN: wrapper } });
    assert.equal(plan.source, "managed", `record ${payload} must not select a CLI`);
    assert.deepEqual(plan.target, {
      kind: "direct",
      value: { command: managedCliBinary("1.4.5"), args: ["acp", "--app_data_dir=antigravity-acp"] },
    });
  }
}

// Quota inspection is read-only: auto prefers a usable CLI and never writes the
// wrapper or the recorded decision.
{
  stubAgy("echo 4.0.0");
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await inspectFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: path.join(bin, "agy") });
  assertPlanUntouched(stateDir, env, "inspect auto cli");
}

// Auto without a usable CLI reports the installed managed agy CLI.
{
  removeAgy();
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await inspectFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: managedCliBinary("1.4.5") });
  assertPlanUntouched(stateDir, env, "inspect auto managed");
}

// Auto prefers the managed agy CLI over an installed legacy .par fallback.
{
  removeAgy();
  setManagedCliVersion("1.6.2");
  setManagedVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.managedVersion, "1.6.2");
  assert.deepEqual(plan.target, {
    kind: "direct",
    value: { command: managedCliBinary("1.6.2"), args: ["acp", "--app_data_dir=antigravity-acp"] },
  });
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// Auto with only a legacy .par leaves the managed agy CLI install to prepare.
{
  removeAgy();
  removeManagedCli();
  setManagedVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.equal(plan.target, undefined);
  assert.deepEqual(plan.quota, { kind: "none" });
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// A pinned CLI source never falls back to managed or downloads anything.
{
  removeAgy();
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "cli");
  await assert.rejects(inspectFor(stateDir, { env }), /runtimeSource is "cli"/);
  assert.equal(env.AGY_ACP_BIN, undefined);
  assert.equal(fs.existsSync(wrapperPath(stateDir)), false);
  assert.equal(fs.existsSync(recordPath(stateDir)), false);
}

// An explicit non-wrapper AGY_ACP_BIN reports the ACP runtime.
{
  const env = freshEnv();
  env.AGY_ACP_BIN = "/opt/custom-agy";
  const stateDir = freshStateDir();
  const plan = await inspectFor(stateDir, { env });
  assert.equal(plan.source, "env");
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "acp", command: "/opt/custom-agy", args: [] });
  assert.equal(env.AGY_ACP_BIN, "/opt/custom-agy");
}

// An explicit runtime retains home expansion and native Linux launch arguments.
{
  const explicit = path.join(home, "bin", "runtime-native");
  fs.mkdirSync(path.dirname(explicit), { recursive: true });
  fs.copyFileSync("/bin/echo", explicit);
  fs.chmodSync(explicit, 0o755);
  const env = freshEnv();
  env.AGY_ACP_BIN = "~/bin/runtime-native";
  const plan = await inspectFor(freshStateDir(), { env, platform: "linux" });
  assert.deepEqual(plan.target, { kind: "direct", value: { command: explicit, args: ["--uid="] } });
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "acp", command: explicit, args: ["--uid="] });
}

// The adapter wrapper prefers a recorded executable CLI without writing it.
{
  removeAgy();
  const recorded = path.join(work, "quota-recorded-agy");
  fs.writeFileSync(recorded, "#!/bin/sh\necho 9.9.9\n");
  fs.chmodSync(recorded, 0o755);
  const stateDir = freshStateDir();
  const wrapper = wrapperPath(stateDir);
  fs.writeFileSync(recordPath(stateDir), JSON.stringify({
    source: "cli",
    cliPath: recorded,
    cliVersion: "9.9.9",
  }));
  const env = { PATH: "/usr/bin:/bin", AGY_ACP_BIN: wrapper };
  const plan = await inspectFor(stateDir, { env });
  assert.equal(plan.source, "cli");
  assert.deepEqual(quotaSourceForPlan(plan), { kind: "cli", cliPath: recorded });
  assert.equal(env.AGY_ACP_BIN, wrapper);
  assert.equal(fs.existsSync(wrapper), false);
}

// A pinned managed source without an installed runtime reports nothing.
{
  removeAgy();
  fs.rmSync(path.join(home, ".local"), { recursive: true, force: true });
  const env = freshEnv();
  const stateDir = freshStateDir();
  setRuntimeSource(stateDir, "managed");
  await assert.rejects(inspectFor(stateDir, { env }), /runtimeSource is "managed"/);
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// An auto plan with no installed runtime has no spawn target and no quota; it
// reports that installation is still required.
{
  removeAgy();
  fs.rmSync(path.join(home, ".local"), { recursive: true, force: true });
  const env = freshEnv();
  const stateDir = freshStateDir();
  const plan = await planFor(stateDir, { env });
  assert.equal(plan.source, "managed");
  assert.equal(plan.installManaged, true);
  assert.equal(plan.target, undefined);
  assert.deepEqual(plan.quota, { kind: "none" });
  assert.equal(quotaSourceForPlan(plan), undefined);
  assert.throws(() => resolveLaunchSpawn(plan), /No ACP runtime is installed/);
  assert.equal(env.AGY_ACP_BIN, undefined);
}

// The environment is only ever read: a frozen env object must resolve every
// channel without a write, and the caller's env must be identical after.
{
  stubAgy("echo 5.0.0");
  setManagedCliVersion("1.4.5");
  const cliEnv = freshEnv();
  const cliState = freshStateDir();
  const cliBefore = { ...cliEnv };
  Object.freeze(cliEnv);
  const cliPlan = await planFor(cliState, { env: cliEnv });
  assert.equal(cliPlan.source, "cli");
  assert.deepEqual(cliEnv, cliBefore, "cli: env must not be mutated");

  const envEnv = freshEnv();
  envEnv.AGY_ACP_BIN = "/opt/custom-agy";
  const envState = freshStateDir();
  const envBefore = { ...envEnv };
  Object.freeze(envEnv);
  const explicitPlan = await planFor(envState, { env: envEnv });
  assert.equal(explicitPlan.source, "env");
  assert.deepEqual(envEnv, envBefore, "env: env must not be mutated");

  removeAgy();
  const managedEnv = freshEnv();
  const managedState = freshStateDir();
  const managedBefore = { ...managedEnv };
  Object.freeze(managedEnv);
  const managedPlan = await planFor(managedState, { env: managedEnv });
  assert.equal(managedPlan.source, "managed");
  assert.deepEqual(managedEnv, managedBefore, "managed: env must not be mutated");
}

// Two plans resolved in one process stay independent, and spawning keeps
// working after AGY_ACP_BIN is absent or points somewhere else.
{
  const binA = path.join(work, "bin-a");
  const binB = path.join(work, "bin-b");
  const recordA = path.join(work, "agy-a-argv.txt");
  const recordB = path.join(work, "agy-b-argv.txt");
  stubAgy(`if [ "$1" = "acp" ] && [ "$2" = "--version" ]; then echo 1.5.3; exit 0; fi\nprintf '%s\\n' "$@" > '${recordA}'`, binA);
  stubAgy(`if [ "$1" = "acp" ] && [ "$2" = "--version" ]; then echo 1.6.0; exit 0; fi\nprintf '%s\\n' "$@" > '${recordB}'`, binB);
  const stateA = freshStateDir();
  const stateB = freshStateDir();
  const envA = { PATH: `${binA}${path.delimiter}/usr/bin:/bin` };
  const envB = { PATH: `${binB}${path.delimiter}/usr/bin:/bin` };
  const planA = await planFor(stateA, { env: envA });
  const planB = await planFor(stateB, { env: envB });
  assert.equal(planA.source, "cli");
  assert.equal(planB.source, "cli");
  assert.equal(planA.cliPath, path.join(binA, "agy"));
  assert.equal(planB.cliPath, path.join(binB, "agy"));
  assert.notEqual(planA.target?.kind === "wrapper" ? planA.target.sha256 : undefined,
    planB.target?.kind === "wrapper" ? planB.target.sha256 : undefined);
  const previousBin = process.env.AGY_ACP_BIN;
  try {
    process.env.AGY_ACP_BIN = "/usr/bin/false";
    fs.rmSync(recordA, { force: true });
    const launchA = resolveLaunchSpawn(planA);
    assert.equal(spawnSync(launchA.command, [...launchA.args, "--plan-a"], { env: envA, encoding: "utf8" }).status, 0);
    assert.deepEqual(fs.readFileSync(recordA, "utf8").trimEnd().split("\n").slice(0, 2), ["acp", "--app_data_dir=antigravity-acp"]);
    assert.equal(fs.readFileSync(recordA, "utf8").trimEnd().split("\n").at(-1), "--plan-a");
    delete process.env.AGY_ACP_BIN;
    fs.rmSync(recordB, { force: true });
    const launchB = resolveLaunchSpawn(planB);
    assert.equal(spawnSync(launchB.command, [...launchB.args, "--plan-b"], { env: envB, encoding: "utf8" }).status, 0);
    assert.equal(fs.readFileSync(recordB, "utf8").trimEnd().split("\n").at(-1), "--plan-b");
  } finally {
    if (previousBin === undefined) delete process.env.AGY_ACP_BIN;
    else process.env.AGY_ACP_BIN = previousBin;
  }
}

// A direct env plan spawns its exact command and arguments.
{
  const direct = path.join(work, "direct-runtime");
  const argvRecord = path.join(work, "direct-argv.txt");
  fs.writeFileSync(direct, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argvRecord}'\n`);
  fs.chmodSync(direct, 0o755);
  const env = freshEnv();
  env.AGY_ACP_BIN = direct;
  const plan = await planFor(freshStateDir(), { env });
  assert.equal(plan.source, "env");
  const launch = resolveLaunchSpawn(plan);
  assert.equal(launch.command, direct);
  assert.deepEqual(launch.args, []);
  assert.equal(spawnSync(launch.command, [...launch.args, "--direct"], { env, encoding: "utf8" }).status, 0);
  assert.equal(fs.readFileSync(argvRecord, "utf8").trimEnd(), "--direct");
  assert.equal(env.AGY_ACP_BIN, direct);
}

// A recorded CLI decision carries the identity of the exact binary its version
// came from. An unchanged stamp reuses the recorded version without spawning
// `agy acp --version`, and an identical decision never rewrites the record.
function probeCount(log: string): number {
  try {
    return fs.readFileSync(log, "utf8").trimEnd().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

{
  removeAgy();
  const probeLog = path.join(work, "agy-probe.log");
  const cliFile = path.join(bin, "agy");
  const stub = (version: string) => stubAgy(`if [ "$1" = "acp" ] && [ "$2" = "--version" ]; then\n  printf 'probe\\n' >> '${probeLog}'\n  echo ${version}\n  exit 0\nfi`);
  stub("9.9.9");
  setManagedCliVersion("1.4.5");
  const env = freshEnv();
  const stateDir = freshStateDir();
  const first = await planFor(stateDir, { env });
  assert.equal(first.source, "cli");
  assert.equal(probeCount(probeLog), 1);
  const firstRecord = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8"));
  assert.equal(typeof firstRecord.cliStamp, "string", "the record must carry the binary stamp");
  // Windows reports dev/ino 0 for every file, so the stamp also carries
  // mtime, ctime and size rather than trusting the path alone.
  assert.match(firstRecord.cliStamp, /^\d+:\d+:\d+(?:\.\d+)?:\d+(?:\.\d+)?:\d+$/u);
  const recordIno = fs.statSync(recordPath(stateDir)).ino;

  const repeated = await planFor(stateDir, { env });
  assert.equal(repeated.source, "cli");
  assert.equal(repeated.cliVersion, "9.9.9");
  assert.equal(probeCount(probeLog), 1, "an unchanged stamp must reuse the recorded version");
  const repeatedRecord = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8"));
  assert.equal(repeatedRecord.decidedAt, firstRecord.decidedAt, "an identical decision must not rewrite the record");
  assert.equal(fs.statSync(recordPath(stateDir)).ino, recordIno, "the record file must not be replaced");

  // Quota inspection is read-only and must reuse the same recorded version
  // without spawning the CLI version probe.
  const inspected = await inspectFor(stateDir, { env });
  assert.equal(inspected.source, "cli");
  assert.equal(inspected.cliVersion, "9.9.9");
  assert.equal(probeCount(probeLog), 1, "inspection must reuse the stamp");
  assert.equal(JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8")).decidedAt, firstRecord.decidedAt);

  // A self-updated binary changes the stamp and must be probed again.
  stub("9.9.10");
  const mutated = await planFor(stateDir, { env });
  assert.equal(mutated.source, "cli");
  assert.equal(mutated.cliVersion, "9.9.10", "a changed binary must not reuse the recorded version");
  assert.equal(probeCount(probeLog), 2);

  // An older record without a stamp is re-probed once and then upgraded.
  const upgradedRecord = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8"));
  delete upgradedRecord.cliStamp;
  fs.writeFileSync(recordPath(stateDir), JSON.stringify(upgradedRecord));
  const withoutStamp = await planFor(stateDir, { env });
  assert.equal(withoutStamp.cliVersion, "9.9.10");
  assert.equal(probeCount(probeLog), 3, "missing metadata must be re-probed");
  assert.equal(typeof JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8")).cliStamp, "string");

  // A matching stamp alone is not enough: the recorded path must be the same
  // executable that PATH resolves.
  const currentStamp = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8")).cliStamp;
  fs.writeFileSync(recordPath(stateDir), JSON.stringify({
    source: "cli",
    cliPath: path.join(work, "other-agy"),
    cliVersion: "0.0.1",
    cliStamp: currentStamp,
  }));
  const otherPath = await planFor(stateDir, { env });
  assert.equal(otherPath.cliVersion, "9.9.10", "a stamp must not override a different recorded path");
  assert.equal(probeCount(probeLog), 4);
  assert.equal(fs.readFileSync(cliFile, "utf8").includes("9.9.10"), true);
}

// The recorded off-PATH CLI is re-probed when its stamp is stale and reused
// without a subprocess when the stamp still matches.
{
  removeAgy();
  const recordedCliPath = path.join(work, "recorded-stamp-agy");
  const probeLog = path.join(work, "recorded-stamp-probe.log");
  fs.writeFileSync(recordedCliPath, `#!/bin/sh\nif [ "$1" = "acp" ] && [ "$2" = "--version" ]; then\n  printf 'probe\\n' >> '${probeLog}'\n  echo 2.2.2\n  exit 0\nfi\n`);
  fs.chmodSync(recordedCliPath, 0o755);
  const stateDir = freshStateDir();
  const wrapper = wrapperPath(stateDir);
  fs.writeFileSync(wrapper, "#!/bin/sh\nexit 0\n");
  fs.writeFileSync(recordPath(stateDir), JSON.stringify({
    source: "cli",
    cliPath: recordedCliPath,
    cliVersion: "1.1.1",
    cliStamp: "0:0:0:0:0",
  }));
  const env = { PATH: "/usr/bin:/bin", AGY_ACP_BIN: wrapper };
  const stale = await planFor(stateDir, { env });
  assert.equal(stale.source, "cli");
  assert.equal(stale.cliVersion, "2.2.2", "a stale stamp must be re-probed");
  assert.equal(probeCount(probeLog), 1);
  const record = JSON.parse(fs.readFileSync(recordPath(stateDir), "utf8"));
  assert.notEqual(record.cliStamp, "0:0:0:0:0");
  assert.equal(record.cliVersion, "2.2.2");

  const reused = await planFor(stateDir, { env });
  assert.equal(reused.cliVersion, "2.2.2");
  assert.equal(probeCount(probeLog), 1, "a matching off-PATH stamp must reuse the recorded version");
}

console.log("acp-runtime-source: all launch plan cases passed");
} finally {
  fs.rmSync(work, { recursive: true, force: true });
}
