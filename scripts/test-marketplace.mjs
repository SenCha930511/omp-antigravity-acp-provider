import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { resolveCommandProbe } from "../extension/runtime/launch.ts";
import { quoteBatchArgument } from "../marketplace/antigravity-acp/provision.ts";

const execute = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temporary = await fs.mkdtemp(path.join(tmpdir(), "omp-marketplace-integration-"));
const home = await fs.mkdtemp(path.join(tmpdir(), "omp-marketplace-home-"));
const profiles = path.join(home, ".omp/profiles");
await fs.mkdir(profiles, { recursive: true });
const profile = `acp-marketplace-test-${randomUUID()}`;
const profileRoot = path.join(profiles, profile);
await fs.mkdir(profileRoot);
const env = { ...process.env, HOME: home, USERPROFILE: home, OMP_PROFILE: profile,
  AGY_ACP_BIN: process.platform === "win32" ? "missing-acp-runtime.exe" : "/usr/bin/false" };
delete env.PI_CODING_AGENT_DIR;
delete env.PI_CONFIG_DIR;
const runOmp = (args, options = {}) => {
  const ompCommand = process.env.OMP_ACP_OMP_COMMAND ?? (process.platform === "win32" ? "omp.cmd" : "omp");
  const resolved = resolveCommandProbe(
    ompCommand,
    process.platform === "win32" ? args.map(quoteBatchArgument) : args,
  );
  return execute(resolved.command, resolved.args, {
    cwd: temporary,
    env,
    timeout: 300_000,
    maxBuffer: 2 * 1024 * 1024,
    ...options,
    windowsHide: true,
    windowsVerbatimArguments: process.platform === "win32",
  });
};
const command = (...args) => runOmp(args);

async function isAdapterPublished(version) {
  const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
  const args = ["view", `omp-antigravity-acp-provider@${version}`, "version"];
  const resolved = resolveCommandProbe(
    npmCommand,
    process.platform === "win32" ? args.map(quoteBatchArgument) : args,
  );
  try {
    await execute(resolved.command, resolved.args, {
      timeout: 60_000,
      windowsHide: true,
      windowsVerbatimArguments: process.platform === "win32",
    });
    return true;
  } catch (error) {
    const stderr = error && typeof error === "object" && "stderr" in error ? String(error.stderr) : "";
    if (/E404|No match found/i.test(stderr)) return false;
    throw error;
  }
}

async function verifyFirstLoad() {
  const cold = await command("models", "antigravity-acp-provider", "--json");
  const models = JSON.parse(cold.stdout).models;
  assert.ok(models.some(model => model.provider === "antigravity-acp-provider"));
  console.log("First-load npm preparation and automatic OMP provider loading: PASS");

  // An invalid registry proves that a second process needs only the local cache.
  const warm = await runOmp(["models", "antigravity-acp-provider", "--json"], {
    env: { ...env, npm_config_offline: "true", npm_config_registry: "http://127.0.0.1:1" },
    timeout: 60_000,
  });
  assert.deepEqual(JSON.parse(warm.stdout).models, models);
  console.log("Second process reuses cached adapter with npm offline: PASS");
}

const remote = process.argv.includes("--remote");
const tag = process.env.TAG?.trim();
if (remote) {
  assert.ok(tag, "TAG env is required with --remote to pin the marketplace install to the release tag");
}
const tagCheckout = remote ? await fs.mkdtemp(path.join(tmpdir(), "omp-marketplace-tag-")) : undefined;

try {
  let source = root;
  if (remote) {
    // OMP owner/repo marketplace adds have no ref support, so clone the exact
    // release tag and install from that checkout instead of the default branch.
    await execute("git", ["clone", "--depth", "1", "--branch", tag,
      "https://github.com/SenCha930511/omp-antigravity-acp-provider.git", tagCheckout], { timeout: 300_000 });
    source = tagCheckout;
  }
  await command("plugin", "marketplace", "add", source);
  const discovery = await command("plugin", "discover", "sencha-plugins");
  assert.ok(discovery.stdout.includes("omp-antigravity-acp-provider"));
  console.log("Marketplace add and plugin discovery: PASS");
  await command("plugin", "install", "omp-antigravity-acp-provider@sencha-plugins");
  console.log("Marketplace install and plugin registration: PASS");
  let firstLoad = true;
  if (remote) {
    // Confirm the checkout cloned at TAG is what OMP actually installed.
    const expectedVersion = tag.replace(/^v/, "");
    const listed = JSON.parse((await command("plugin", "list", "--json")).stdout);
    assert.ok(Array.isArray(listed.marketplace), "plugin list must expose marketplace entries");
    const installed = listed.marketplace.filter(entry => entry.id?.startsWith("omp-antigravity-acp-provider@"));
    assert.equal(installed.length, 1, "exactly one omp-antigravity-acp-provider marketplace entry must be installed");
    assert.ok(installed[0].entries.length > 0, "installed marketplace entry must carry a version");
    for (const entry of installed[0].entries) {
      assert.equal(entry.version, expectedVersion,
        `installed marketplace version must equal release tag ${tag} without the leading v`);
    }
    console.log(`Marketplace install pinned to release tag ${tag}: PASS`);
    firstLoad = await isAdapterPublished(expectedVersion);
    if (!firstLoad) {
      if (process.env.REQUIRE_PUBLISHED === "1") {
        throw new Error(`Adapter ${expectedVersion} is not published on npm; the release gate requires it`);
      }
      // Backfill tags may predate their npm publish; the launcher can only
      // download the adapter from the registry, so skip the first-load checks.
      console.log(`Adapter ${expectedVersion} is not published on npm; first-load checks skipped`);
    }
  }
  if (firstLoad) await verifyFirstLoad();
  await command("plugin", "uninstall", "omp-antigravity-acp-provider@sencha-plugins");
  await command("plugin", "marketplace", "remove", "sencha-plugins");
  console.log("Marketplace uninstall and source removal: PASS");
} finally {
  if (tagCheckout) await fs.rm(tagCheckout, { recursive: true, force: true });
  await fs.rm(profileRoot, { recursive: true, force: true });
  await fs.rm(temporary, { recursive: true, force: true });
  await fs.rm(home, { recursive: true, force: true });
  console.log("Removed isolated OMP profile, HOME, adapter dependencies and test workspace");
}
