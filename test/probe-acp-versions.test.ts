import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { findAgy, isTrustedPathEntry, killTree } from "../scripts/probe-acp-versions.mjs";

test("rejects relative and node_modules PATH entries", () => {
  assert.equal(isTrustedPathEntry("relative/bin"), false);
  assert.equal(isTrustedPathEntry(path.join("node_modules", ".bin")), false);
  assert.equal(isTrustedPathEntry(path.resolve("node_modules/.bin")), false);
  assert.equal(isTrustedPathEntry(path.resolve("tools/node_modules/.bin")), false);
  assert.equal(isTrustedPathEntry(path.resolve("tools/bin")), true);
});

test("findAgy skips an impostor under node_modules/.bin", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-probe-test-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const untrusted = path.join(root, "node_modules", ".bin");
  const trusted = path.join(root, "bin");
  await fs.mkdir(untrusted, { recursive: true });
  await fs.mkdir(trusted, { recursive: true });
  const name = process.platform === "win32" ? "agy.exe" : "agy";
  const fake = path.join(untrusted, name);
  const real = path.join(trusted, name);
  await fs.writeFile(fake, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await fs.writeFile(real, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const previous = process.env.PATH;
  process.env.PATH = [untrusted, trusted].join(path.delimiter);
  t.after(() => {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  });
  assert.equal(await findAgy(), real);
});

function isPidMessage(value: unknown): value is { pid: number } {
  return value !== null && typeof value === "object" && "pid" in value &&
    typeof value.pid === "number" && Number.isInteger(value.pid) && value.pid > 0;
}

test("killTree terminates descendants", { skip: process.platform === "win32" }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-acp-probe-tree-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const script = path.join(root, "tree.mjs");
  await fs.writeFile(script, `
    import { spawn } from "node:child_process";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    process.send({ pid: child.pid });
    setInterval(() => {}, 1000);
  `);
  const child = spawn(process.execPath, [script], { detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"] });
  t.after(() => {
    if (child.pid) {
      try { process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });
  const pid = await new Promise<number>((resolve, reject) => {
    child.once("message", message => {
      if (!isPidMessage(message)) {
        reject(new Error("child reported an invalid grandchild pid"));
        return;
      }
      resolve(message.pid);
    });
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`child exited before reporting its grandchild (${code})`)));
  });
  killTree(child);
  await new Promise(resolve => child.once("close", resolve));
  for (let i = 0; i < 1_000; i++) {
    try {
      process.kill(pid, 0);
      await setImmediate();
    } catch {
      return;
    }
  }
  assert.fail("grandchild survived killTree");
});
