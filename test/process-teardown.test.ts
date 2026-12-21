import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { AntigravityProcess } from "../extension/runtime/process.ts";

test("account child env sets the account home without inventing SSH markers", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-process-account-env-"));
  const out = path.join(work, "env.json");
  const accountHome = path.join(work, "accounts", "acct-a");
  const processUnderTest = new AntigravityProcess({
    cwd: work,
    command: process.execPath,
    args: [
      "-e",
      "require('node:fs').writeFileSync(process.argv[1], JSON.stringify({ ssh: process.env.SSH_CONNECTION ?? null, home: process.env.GEMINI_HOME ?? null, storage: process.env.AGY_ACP_FORCE_FILE_STORAGE ?? null })); process.stdin.resume();",
      out,
    ],
    env: { PATH: process.env.PATH },
    accountGeminiHome: accountHome,
  });
  try {
    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(out) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(fs.existsSync(out), "the fixture must write the child environment");
    const child = JSON.parse(fs.readFileSync(out, "utf8")) as { ssh: string | null; home: string | null; storage: string | null };
    assert.equal(child.ssh, null, "account children must not receive a fabricated SSH_CONNECTION");
    assert.equal(child.home, accountHome);
    assert.equal(child.storage, "1");
  } finally {
    await processUnderTest.close().catch(() => undefined);
    fs.rmSync(work, { recursive: true, force: true });
  }
});

test("process close ends ACP stdin so a runtime can clean up before any forced kill", async () => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "omp-process-teardown-"));
  const ready = path.join(work, "ready");
  const marker = path.join(work, "eof");
  const fixture = path.resolve("test/fixtures/teardown-agent.mjs");
  const processUnderTest = new AntigravityProcess({
    cwd: work,
    command: process.execPath,
    args: [fixture, ready, marker],
  });
  try {
    const deadline = Date.now() + 2_000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(fs.existsSync(ready), "the fixture must install its stdin handlers before close()");
    const started = Date.now();
    await processUnderTest.close();
    const exit = await processUnderTest.exited;
    assert.equal(exit.signal, null, "the fixture must exit on stdin EOF, not on a signal");
    assert.equal(exit.code, 0);
    assert.equal(fs.readFileSync(marker, "utf8"), "eof");
    assert.ok(Date.now() - started < 1_500, "close() must not wait for the forced-kill grace");
  } finally {
    await processUnderTest.close().catch(() => undefined);
    fs.rmSync(work, { recursive: true, force: true });
  }
});
