import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureManagedRuntime, platformKey } from "../extension/runtime/managed.ts";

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
    const seams = {
      resolveLatestRelease: async () => ({ release, officialVersion: release.version }),
      installRuntime: async () => {
        installs += 1;
        return { version: release.version, changed: true, binary };
      },
    };
    await ensureManagedRuntime(undefined, seams);
    assert.equal(installs, 0, "a valid installed payload must not reinstall");

    // Same byte length: only the recorded SHA-256 can detect this damage.
    fs.writeFileSync(binary, "#!/bin/sh\nexit 1\n");
    await ensureManagedRuntime(undefined, seams);
    assert.equal(installs, 1, "an equal-version payload with a different hash must be repaired");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(work, { recursive: true, force: true });
  }
});