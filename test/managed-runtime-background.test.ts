import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureManagedRuntime, inspectRuntimeSetup, platformKey } from "../extension/runtime/managed.ts";

const DAY_MS = 24 * 60 * 60_000;
const ENV_KEYS = ["HOME", "USERPROFILE", "GEMINI_HOME", "PI_CODING_AGENT_DIR", "AGY_ACP_BIN", "PATH"] as const;

// This file owns a fresh module instance, so its first check needs no clock
// bump; later tests still start beyond any schedule an earlier test left.
let fakeNow = Date.now() + 2 * DAY_MS;

function isolate(t: TestContext, work: string, home: string): boolean {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  fs.mkdirSync(home, { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.GEMINI_HOME = path.join(work, "gemini-home");
  process.env.PI_CODING_AGENT_DIR = path.join(work, "pi-agent");
  process.env.PATH = "";
  delete process.env.AGY_ACP_BIN;
  const configPath = path.join(work, "pi-agent", "antigravity-acp-provider", "config.json");
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify({ runtimeSource: "managed-acp" }));
  t.after(() => {
    for (const key of ENV_KEYS) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  });
  if (os.homedir() !== home) {
    t.skip("os.homedir() does not follow HOME in this runtime");
    return false;
  }
  return true;
}

function installManagedFixture(home: string, version: string) {
  const managedRoot = path.join(home, ".local", "opt", "agy-acp", "current");
  fs.mkdirSync(managedRoot, { recursive: true });
  const binaryName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
  const harnessName = process.platform === "win32" ? "localharness_external.exe" : "localharness_external";
  const binary = path.join(managedRoot, binaryName);
  const harness = path.join(managedRoot, harnessName);
  const binaryContents = "#!/bin/sh\nexit 0\n";
  const harnessContents = "harness";
  fs.writeFileSync(binary, binaryContents);
  fs.writeFileSync(harness, harnessContents);
  fs.chmodSync(binary, 0o755);
  fs.chmodSync(harness, 0o755);
  const release = {
    version,
    platform: platformKey(),
    archive: "fixture.zip",
    archiveSha256: "0".repeat(64),
    archiveBytes: 1,
    binaryName,
    binaryBytes: Buffer.byteLength(binaryContents),
    harnessName,
    harnessBytes: Buffer.byteLength(harnessContents),
    args: [] as string[],
  };
  fs.writeFileSync(path.join(managedRoot, "install-integrity.json"), JSON.stringify({
    version: release.version,
    platform: release.platform,
    archive: release.archive,
    archiveSha256: release.archiveSha256,
    archiveBytes: release.archiveBytes,
    binaryName: release.binaryName,
    binaryBytes: release.binaryBytes,
    binarySha256: createHash("sha256").update(binaryContents).digest("hex"),
    harnessName: release.harnessName,
    harnessBytes: release.harnessBytes,
    harnessSha256: createHash("sha256").update(harnessContents).digest("hex"),
    installedAt: new Date().toISOString(),
  }));
  return { release, binary };
}

test("a background update check installs an approved newer release", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-background-install-"));
  const home = path.join(work, "home");
  if (!isolate(t, work, home)) return;
  const { release: installed, binary } = installManagedFixture(home, "1.0.0");
  const approved = { ...installed, version: "2.0.0" };
  fakeNow += 2 * DAY_MS;
  const updates: Promise<void>[] = [];
  let installs = 0;
  await ensureManagedRuntime(undefined, {
    now: () => fakeNow,
    onBackgroundUpdate: (promise: Promise<void>) => { updates.push(promise); },
    resolveLatestRelease: async () => ({ release: approved, officialVersion: approved.version }),
    installRuntime: async () => {
      installs += 1;
      return { version: approved.version, changed: true, binary };
    },
  });
  assert.equal(updates.length, 1, "a valid managed runtime schedules one background check");
  await updates[0]!;
  assert.equal(installs, 1, "the background check installs the approved release");
});

test("a damaged newer-than-approved payload is reported without a downgrade", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-background-newer-damaged-"));
  const home = path.join(work, "home");
  if (!isolate(t, work, home)) return;
  const { release: installed, binary } = installManagedFixture(home, "999.0.0");
  fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n");
  fakeNow += 2 * DAY_MS;
  let installs = 0;
  await assert.rejects(ensureManagedRuntime(undefined, {
    now: () => fakeNow,
    resolveLatestRelease: async () => ({ release: { ...installed, version: "1.0.0" }, officialVersion: "1.0.0" }),
    installRuntime: async () => {
      installs += 1;
      throw new Error("a newer-than-approved payload must not be downgraded");
    },
  }), /damaged and newer than the approved 1\.0\.0/u);
  assert.equal(installs, 0, "a newer-than-approved payload must not be downgraded");
  assert.equal(inspectRuntimeSetup().backgroundError, undefined, "the failure happens before a background check");
});

test("a background update failure is reported without blocking the installed runtime", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-background-failure-"));
  const home = path.join(work, "home");
  if (!isolate(t, work, home)) return;
  const { release: installed } = installManagedFixture(home, "1.0.0");
  const approved = { ...installed, version: "2.0.0" };
  fakeNow += 2 * DAY_MS;
  const updates: Promise<void>[] = [];
  await ensureManagedRuntime(undefined, {
    now: () => fakeNow,
    onBackgroundUpdate: (promise: Promise<void>) => { updates.push(promise); },
    resolveLatestRelease: async () => ({ release: approved, officialVersion: approved.version }),
    installRuntime: async () => { throw new Error("synthetic background update failure"); },
  });
  await updates[0]!;
  assert.match(inspectRuntimeSetup().backgroundError ?? "", /synthetic background update failure/u);
});

test("an intact newer-than-approved payload is retained and still schedules a check", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-background-newer-intact-"));
  const home = path.join(work, "home");
  if (!isolate(t, work, home)) return;
  const { release: installed } = installManagedFixture(home, "999.0.0");
  fakeNow += 2 * DAY_MS;
  const updates: Promise<void>[] = [];
  let installs = 0;
  await ensureManagedRuntime(undefined, {
    now: () => fakeNow,
    onBackgroundUpdate: (promise: Promise<void>) => { updates.push(promise); },
    resolveLatestRelease: async () => ({ release: { ...installed, version: "1.0.0" }, officialVersion: "1.0.0" }),
    installRuntime: async () => {
      installs += 1;
      throw new Error("an intact newer payload must not be replaced by an older release");
    },
  });
  assert.equal(updates.length, 1, "the background check still runs for a newer payload");
  await updates[0]!;
  assert.equal(installs, 0, "the background check must not downgrade an intact newer payload");
  assert.equal(inspectRuntimeSetup().backgroundError, undefined, "an intact newer payload is not an error");
});

test("readiness resolves without waiting on a pending background update check", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-background-pending-"));
  const home = path.join(work, "home");
  if (!isolate(t, work, home)) return;
  installManagedFixture(home, "1.0.0");
  fakeNow += 2 * DAY_MS;
  let checks = 0;
  const pending = Promise.withResolvers<never>();
  const seams = {
    now: () => fakeNow,
    resolveLatestRelease: () => {
      checks += 1;
      return pending.promise;
    },
    installRuntime: async () => {
      throw new Error("a pending check must not install");
    },
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const first = await Promise.race([
    ensureManagedRuntime(undefined, seams).then(() => "ready" as const),
    new Promise<"immediate">(resolve => { timer = setTimeout(() => resolve("immediate"), 1_000); }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
  assert.equal(first, "ready", "readiness must not await the network check");
  assert.equal(checks, 1, "exactly one background check starts");
  await ensureManagedRuntime(undefined, seams);
  assert.equal(checks, 1, "a pending check suppresses another one");
});
