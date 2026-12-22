import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  ensureManagedRuntime,
  inspectRuntimeSetup,
  isStaleLock,
  platformKey,
  tryClaimStaleLock,
  updateAntigravityAcpRuntime,
  withInstallLock,
} from "../extension/runtime/managed.ts";

// The module keeps one process-wide update-check timestamp. Start every test's
// deterministic clock beyond any schedule an earlier test left behind.
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60_000;
let fakeNow = 0;

function advanceClock(ms = 2 * UPDATE_CHECK_INTERVAL_MS): void {
  fakeNow += ms;
}

test("automatic readiness repairs same-size payload corruption instead of trusting the version record", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-integrity-"));
  const home = path.join(work, "home");
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
  };
  try {
    fs.mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GEMINI_HOME = path.join(work, "gemini-home");
    process.env.PI_CODING_AGENT_DIR = path.join(work, "pi-agent");
    process.env.PATH = "";
    delete process.env.AGY_ACP_BIN;
    if (os.homedir() !== home) {
      t.skip("os.homedir() does not follow HOME in this runtime");
      return;
    }
    const configPath = path.join(work, "pi-agent", "antigravity-acp-provider", "config.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ runtimeSource: "managed-acp" }));

    const managedRoot = path.join(home, ".local", "opt", "agy-acp", "current");
    fs.mkdirSync(managedRoot, { recursive: true });
    const binaryName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
    const harnessName = process.platform === "win32" ? "localharness_external.exe" : "localharness_external";
    const binary = path.join(managedRoot, binaryName);
    const harness = path.join(managedRoot, harnessName);
    const originalBinary = "#!/bin/sh\nexit 0\n";
    const originalHarness = "harness";
    fs.writeFileSync(binary, originalBinary);
    fs.writeFileSync(harness, originalHarness);
    fs.chmodSync(binary, 0o755);
    fs.chmodSync(harness, 0o755);
    const release = {
      version: "1.4.5",
      platform: platformKey(),
      archive: "fixture.zip",
      archiveSha256: "0".repeat(64),
      archiveBytes: 1,
      binaryName,
      binaryBytes: Buffer.byteLength(originalBinary),
      harnessName,
      harnessBytes: Buffer.byteLength(originalHarness),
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
      binarySha256: createHash("sha256").update(originalBinary).digest("hex"),
      harnessName: release.harnessName,
      harnessBytes: release.harnessBytes,
      harnessSha256: createHash("sha256").update(originalHarness).digest("hex"),
      installedAt: new Date().toISOString(),
    }));

    let installs = 0;
    advanceClock();
    const updates: Promise<void>[] = [];
    const seams = {
      now: () => fakeNow,
      onBackgroundUpdate: (promise: Promise<void>) => { updates.push(promise); },
      resolveLatestRelease: async () => ({ release, officialVersion: release.version }),
      installRuntime: async () => {
        installs += 1;
        return { version: release.version, changed: true, binary };
      },
    };
    await ensureManagedRuntime(undefined, seams);
    await updates[0]!;
    assert.equal(installs, 0, "a valid installed payload must not reinstall");
    await ensureManagedRuntime(undefined, seams);
    assert.equal(updates.length, 1, "a readiness call inside the interval must not check again");

    // Same byte length: only the recorded SHA-256 can detect this damage.
    fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n");
    advanceClock(UPDATE_CHECK_INTERVAL_MS + 1);
    await ensureManagedRuntime(undefined, seams);
    assert.equal(installs, 1, "an equal-version payload with a different hash must be repaired before launch");
    assert.equal(updates.length, 1, "a damaged payload is repaired inline, not scheduled behind a launch");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("hashless legacy records are not trusted or adopted", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-legacy-"));
  const home = path.join(work, "home");
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
  };
  try {
    fs.mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GEMINI_HOME = path.join(work, "gemini-home");
    process.env.PI_CODING_AGENT_DIR = path.join(work, "pi-agent");
    process.env.PATH = "";
    delete process.env.AGY_ACP_BIN;
    if (os.homedir() !== home) {
      t.skip("os.homedir() does not follow HOME in this runtime");
      return;
    }
    const configPath = path.join(work, "pi-agent", "antigravity-acp-provider", "config.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify({ runtimeSource: "managed-acp" }));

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
      version: "1.4.5",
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
    // A legacy record has the release identity and sizes but no payload hashes.
    // It must not satisfy the equal-version fast path or be adopted.
    fs.writeFileSync(path.join(managedRoot, "install-integrity.json"), JSON.stringify({
      version: release.version,
      platform: release.platform,
      archive: release.archive,
      archiveSha256: release.archiveSha256,
      archiveBytes: release.archiveBytes,
      binaryName: release.binaryName,
      binaryBytes: release.binaryBytes,
      harnessName: release.harnessName,
      harnessBytes: release.harnessBytes,
      installedAt: new Date().toISOString(),
    }));

    let installs = 0;
    advanceClock();
    const updates: Promise<void>[] = [];
    await ensureManagedRuntime(undefined, {
      now: () => fakeNow,
      onBackgroundUpdate: (promise: Promise<void>) => { updates.push(promise); },
      resolveLatestRelease: async () => ({ release, officialVersion: release.version }),
      installRuntime: async () => {
        installs += 1;
        return { version: release.version, changed: true, binary };
      },
    });
    assert.equal(installs, 1, "a hashless equal-version record must go through installRuntime");
    assert.equal(updates.length, 0, "an unverifiable record is repaired inline, not scheduled behind a launch");
    const record = JSON.parse(fs.readFileSync(path.join(managedRoot, "install-integrity.json"), "utf8"));
    assert.equal(record.binarySha256, undefined, "the legacy record must not be adopted with hashes of current files");
    assert.equal(record.harnessSha256, undefined);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});

function exitedProcessId(): number {
  const child = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" });
  assert.equal(child.status, 0);
  assert.ok(child.pid !== undefined);
  return child.pid;
}

test("managed lock treats EPERM as live and never age-expires a live PID", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-lock-stale-"));
  try {
    const lock = path.join(root, ".update-lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({
      pid: 424_242,
      createdAt: Date.now() - 10 * 365 * 24 * 60 * 60_000,
      token: "old-owner",
    }));
    const kill = t.mock.method(process, "kill", () => {
      const error = new Error("operation not permitted") as NodeJS.ErrnoException;
      error.code = "EPERM";
      throw error;
    });
    assert.equal(isStaleLock(lock), false, "EPERM proves the owner process exists");
    kill.mock.mockImplementation(() => true);
    assert.equal(isStaleLock(lock), false, "a live PID must not expire by age");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("stale takeover claim is exclusive and recovers a dead taker", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-lock-claim-"));
  try {
    const lock = path.join(root, ".update-lock");
    fs.mkdirSync(lock);
    const claim = path.join(lock, ".stale-takeover");

    assert.equal(tryClaimStaleLock(lock, "first"), true);
    assert.equal(tryClaimStaleLock(lock, "second"), false, "a live claim must have only one owner");

    fs.writeFileSync(claim, JSON.stringify({ pid: exitedProcessId(), createdAt: Date.now(), token: "crashed" }));
    assert.equal(tryClaimStaleLock(lock, "third"), true, "a dead taker's claim must be recoverable");
    assert.equal(JSON.parse(fs.readFileSync(claim, "utf8")).token, "third");

    // A crash during claim creation can leave an empty file; age it past the
    // short write grace period and verify recovery.
    fs.writeFileSync(claim, "");
    const old = new Date(Date.now() - 5_000);
    fs.utimesSync(claim, old, old);
    assert.equal(tryClaimStaleLock(lock, "fourth"), true, "an interrupted claim write must be recoverable");
    assert.equal(JSON.parse(fs.readFileSync(claim, "utf8")).token, "fourth");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("install lock removes its own directory when the owner file cannot be written", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-lock-write-failure-"));
  const lock = path.join(root, ".update-lock");
  const originalWrite = fs.writeFileSync;
  let failOwnerWrite = true;
  t.mock.method(fs, "writeFileSync", (file: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, options?: fs.WriteFileOptions) => {
    if (failOwnerWrite && String(file).endsWith("owner.json")) {
      throw new Error("synthetic owner write failure");
    }
    return originalWrite(file, data, options);
  });
  try {
    await assert.rejects(
      withInstallLock(root, async () => {}),
      /synthetic owner write failure/,
    );
    assert.equal(fs.existsSync(lock), false, "a failed creator must remove the lock directory");
    failOwnerWrite = false;
    let ran = false;
    await withInstallLock(root, async () => { ran = true; });
    assert.equal(ran, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("managed lock takes over a dead owner and releases only its own token", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-lock-owner-"));
  try {
    const lock = path.join(root, ".update-lock");
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, "owner.json"), JSON.stringify({
      pid: exitedProcessId(),
      createdAt: Date.now(),
      token: "dead-owner",
    }));
    let runs = 0;
    await withInstallLock(root, async () => { runs += 1; });
    assert.equal(runs, 1, "the dead owner's lock must be taken over");
    assert.equal(fs.existsSync(lock), false, "the taker must release its own lock");

    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const pending = withInstallLock(root, async () => {
      entered();
      await gate;
    });
    await started;
    const ownerFile = path.join(lock, "owner.json");
    const replacement = { ...JSON.parse(fs.readFileSync(ownerFile, "utf8")), token: "new-owner" };
    fs.writeFileSync(ownerFile, JSON.stringify(replacement));
    release();
    await pending;
    assert.equal(fs.existsSync(lock), true, "release must not remove a lock owned by another token");
    assert.equal(JSON.parse(fs.readFileSync(ownerFile, "utf8")).token, "new-owner");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("updateAntigravityAcpRuntime installs the signed approved release when the official registry is ahead", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-update-"));
  const prevGeminiHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = path.join(work, "gemini");
  try {
    const progress: string[] = [];
    let installedVersion = "";
    const result = await updateAntigravityAcpRuntime(message => progress.push(message), {
      mode: "managed",
      resolveLatestRelease: async () => ({
        release: {
          version: "1.4.5",
          platform: platformKey(),
          archive: "fixture.zip",
          archiveSha256: "0".repeat(64),
          archiveBytes: 1,
          binaryName: process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par",
          binaryBytes: 1,
          harnessName: process.platform === "win32" ? "localharness_external.exe" : "localharness_external",
          harnessBytes: 1,
          args: [],
        },
        officialVersion: "1.5.0",
      }),
      installRuntime: async (release) => {
        installedVersion = release.version;
        return { version: release.version, changed: true, binary: "/tmp/fixture" };
      },
    });
    assert.equal(installedVersion, "1.4.5");
    assert.deepEqual(result, { version: "1.4.5", changed: true, binary: "/tmp/fixture" });
    assert.match(progress.join("\n"), /official registry lists 1\.5\.0/);
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = prevGeminiHome;
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("ensureManagedRuntime honors explicit configPath and is not blinded by stale AGY_ACP_BIN", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-config-path-"));
  const home = path.join(work, "home");
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
  };
  try {
    fs.mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GEMINI_HOME = path.join(work, "gemini-home");
    process.env.PI_CODING_AGENT_DIR = path.join(work, "pi-agent");
    process.env.PATH = "";
    process.env.AGY_ACP_BIN = process.execPath;
    if (os.homedir() !== home) {
      t.skip("os.homedir() does not follow HOME in this runtime");
      return;
    }

    const ompConfigPath = path.join(work, "omp-agent", "config.json");
    fs.mkdirSync(path.dirname(ompConfigPath), { recursive: true });
    fs.writeFileSync(ompConfigPath, JSON.stringify({ runtimeUpdates: "manual", runtimeSource: "managed-acp" }));

    const managedRoot = path.join(home, ".local", "opt", "agy-acp", "current");
    fs.mkdirSync(managedRoot, { recursive: true });
    const binaryName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
    const harnessName = process.platform === "win32" ? "localharness_external.exe" : "localharness_external";
    const binary = path.join(managedRoot, binaryName);
    const harness = path.join(managedRoot, harnessName);
    const originalBinary = "#!/bin/sh\nexit 0\n";
    const originalHarness = "harness";
    fs.writeFileSync(binary, originalBinary);
    fs.writeFileSync(harness, originalHarness);
    fs.chmodSync(binary, 0o755);
    fs.chmodSync(harness, 0o755);
    fs.writeFileSync(path.join(managedRoot, "install-integrity.json"), JSON.stringify({
      version: "1.4.5",
      platform: platformKey(),
      archive: "fixture.zip",
      archiveSha256: "0".repeat(64),
      archiveBytes: 1,
      binaryName,
      binaryBytes: Buffer.byteLength(originalBinary),
      binarySha256: createHash("sha256").update(originalBinary).digest("hex"),
      harnessName,
      harnessBytes: Buffer.byteLength(originalHarness),
      harnessSha256: createHash("sha256").update(originalHarness).digest("hex"),
      installedAt: new Date().toISOString(),
    }));

    let networkCalls = 0;
    const seams = {
      configPath: ompConfigPath,
      resolveLatestRelease: async () => {
        networkCalls += 1;
        throw new Error("manual mode with valid managed runtime must stay offline");
      },
      installRuntime: async () => {
        throw new Error("manual mode must not install");
      },
    };
    await ensureManagedRuntime(undefined, seams);
    assert.equal(networkCalls, 0);

    fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n");
    await assert.rejects(ensureManagedRuntime(undefined, seams), /\/antigravity-acp update/);
    assert.equal(networkCalls, 0);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("ensureManagedRuntime repairs lost execute bit on agy_acp_server.par before launch resolution", { skip: process.platform === "win32" }, async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-chmod-"));
  const home = path.join(work, "home");
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
  };
  try {
    fs.mkdirSync(home, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GEMINI_HOME = path.join(work, "gemini-home");
    delete process.env.AGY_ACP_BIN;
    process.env.PATH = "";
    if (os.homedir() !== home) {
      t.skip("os.homedir() does not follow HOME in this runtime");
      return;
    }

    const ompConfigPath = path.join(work, "omp-agent", "config.json");
    fs.mkdirSync(path.dirname(ompConfigPath), { recursive: true });
    const managedRoot = path.join(home, ".local", "opt", "agy-acp", "current");
    fs.mkdirSync(managedRoot, { recursive: true });
    const binaryName = "agy_acp_server.par";
    const harnessName = "localharness_external";
    const binary = path.join(managedRoot, binaryName);
    const harness = path.join(managedRoot, harnessName);
    const binaryBody = "#!/bin/sh\nexit 0\n";
    const harnessBody = "harness";
    fs.writeFileSync(binary, binaryBody);
    fs.writeFileSync(harness, harnessBody);
    fs.chmodSync(binary, 0o644);
    fs.chmodSync(harness, 0o644);
    fs.writeFileSync(path.join(managedRoot, "install-integrity.json"), JSON.stringify({
      version: "1.4.5",
      platform: platformKey(),
      archive: "fixture.zip",
      archiveSha256: "0".repeat(64),
      archiveBytes: 1,
      binaryName,
      binaryBytes: Buffer.byteLength(binaryBody),
      binarySha256: createHash("sha256").update(binaryBody).digest("hex"),
      harnessName,
      harnessBytes: Buffer.byteLength(harnessBody),
      harnessSha256: createHash("sha256").update(harnessBody).digest("hex"),
      installedAt: new Date().toISOString(),
    }));

    fs.writeFileSync(ompConfigPath, JSON.stringify({ runtimeUpdates: "manual", runtimeSource: "managed-acp" }));
    process.env.AGY_ACP_BIN = process.execPath;
    const managedSetup = inspectRuntimeSetup({ configPath: ompConfigPath });
    assert.equal(managedSetup.installedVersion, "1.4.5");
    delete process.env.AGY_ACP_BIN;

    let networkCalls = 0;
    const seams = {
      configPath: ompConfigPath,
      resolveLatestRelease: async () => {
        networkCalls += 1;
        throw new Error("must stay offline after repairing +x");
      },
      installRuntime: async () => {
        throw new Error("must not reinstall after repairing +x");
      },
    };
    await ensureManagedRuntime(undefined, seams);
    assert.equal(networkCalls, 0);
    assert.notEqual(fs.statSync(binary).mode & 0o111, 0);
    assert.notEqual(fs.statSync(harness).mode & 0o111, 0);

    fs.writeFileSync(ompConfigPath, JSON.stringify({ runtimeUpdates: "automatic", runtimeSource: "managed-acp" }));
    fs.chmodSync(binary, 0o644);
    await ensureManagedRuntime(undefined, { ...seams, now: () => 0 });
    assert.notEqual(fs.statSync(binary).mode & 0o111, 0);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("configureDefaultAuth preserves GCP ADC, corrupt settings.json, and logged-out state", async (t) => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-managed-auth-preserve-"));
  const home = path.join(work, "home");
  const geminiHome = path.join(work, "gemini");
  const acpDir = path.join(geminiHome, "antigravity-acp");
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GEMINI_HOME: process.env.GEMINI_HOME,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
  };
  try {
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(acpDir, { recursive: true });
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.GEMINI_HOME = geminiHome;
    delete process.env.GEMINI_API_KEY;
    delete process.env.AGY_ACP_BIN;
    process.env.PATH = "";
    if (os.homedir() !== home) {
      t.skip("os.homedir() does not follow HOME in this runtime");
      return;
    }

    const ompConfigPath = path.join(work, "omp-agent", "config.json");
    fs.mkdirSync(path.dirname(ompConfigPath), { recursive: true });
    fs.writeFileSync(ompConfigPath, JSON.stringify({ runtimeUpdates: "manual", runtimeSource: "managed-acp" }));
    const managedRoot = path.join(home, ".local", "opt", "agy-acp", "current");
    fs.mkdirSync(managedRoot, { recursive: true });
    const binaryName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
    const harnessName = process.platform === "win32" ? "localharness_external.exe" : "localharness_external";
    const binary = path.join(managedRoot, binaryName);
    const harness = path.join(managedRoot, harnessName);
    fs.writeFileSync(binary, "#!/bin/sh\nexit 0\n");
    fs.writeFileSync(harness, "harness");
    if (process.platform !== "win32") {
      fs.chmodSync(binary, 0o755);
      fs.chmodSync(harness, 0o755);
    }
    fs.writeFileSync(path.join(managedRoot, "install-integrity.json"), JSON.stringify({
      version: "1.4.5",
      platform: platformKey(),
      archive: "fixture.zip",
      archiveSha256: "0".repeat(64),
      archiveBytes: 1,
      binaryName,
      binaryBytes: fs.statSync(binary).size,
      binarySha256: createHash("sha256").update(fs.readFileSync(binary)).digest("hex"),
      harnessName,
      harnessBytes: fs.statSync(harness).size,
      harnessSha256: createHash("sha256").update(fs.readFileSync(harness)).digest("hex"),
      installedAt: new Date().toISOString(),
    }));

    const settingsPath = path.join(acpDir, "settings.json");

    fs.writeFileSync(settingsPath, "{not valid json");
    await ensureManagedRuntime(undefined, { configPath: ompConfigPath });
    assert.equal(fs.readFileSync(settingsPath, "utf8"), "{not valid json");

    const adcFile = path.join(work, "adc.json");
    fs.writeFileSync(adcFile, "{}");
    process.env.GOOGLE_APPLICATION_CREDENTIALS = adcFile;
    const adcSettings = JSON.stringify({ gcp: { project: "my-gcp-project" } });
    fs.writeFileSync(settingsPath, adcSettings);
    await ensureManagedRuntime(undefined, { configPath: ompConfigPath });
    assert.equal(fs.readFileSync(settingsPath, "utf8"), adcSettings);

    delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    fs.writeFileSync(path.join(acpDir, "logged-out"), "{}");
    fs.writeFileSync(settingsPath, JSON.stringify({ theme: "dark" }));
    await ensureManagedRuntime(undefined, { configPath: ompConfigPath });
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf8")), { theme: "dark" });
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});
