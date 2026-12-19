import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { Diagnostics, instrumentRuntime } from "../extension/diagnostics.ts";
import type { RecoveryObservation } from "../extension/runtime/rebuild-diagnostic.ts";

const cold = { route: "cold", replayedMessages: 6, historySeedSteps: 2 } as const;

test("recovery diagnostics project only public metadata, even for malformed observations", () => {
  const diagnostics = new Diagnostics("", true);
  const input = { ...cold, fallback: "anchor-rejected", acpSessionId: "PRIVATE", ompSessionId: "PRIVATE",
    boundaryId: "PRIVATE", messageId: "PRIVATE", historyFingerprint: "PRIVATE", cwd: "/PRIVATE",
    prompt: "PRIVATE", toolInput: { arg: "PRIVATE" }, content: "PRIVATE" } as const;
  diagnostics.recordRecovery(input);
  for (const invalid of [{ route: "constructor" }, { route: "PRIVATE" }, { replayedMessages: -1 },
    { replayedMessages: Number.MAX_SAFE_INTEGER + 1 }, { historySeedSteps: 1.5 }, { historySeedSteps: { text: "PRIVATE" } }]) {
    diagnostics.recordRecovery({ ...input, ...invalid } as RecoveryObservation);
  }
  for (const fallback of ["constructor", "PRIVATE", { content: "PRIVATE" }]) {
    diagnostics.recordRecovery({ ...input, matchedBy: "PRIVATE", fallback } as unknown as RecoveryObservation);
  }
  const status = diagnostics.status();
  assert.deepEqual(status.recoveries.recent, [{ ...cold, fallback: "anchor-rejected" }, cold, cold, cold]);
  assert.deepEqual(status.recoveries.byFallback, { "anchor-rejected": 1 });
  assert.doesNotMatch(JSON.stringify(status), /PRIVATE/);
});

test("only the latest recovery outcomes contribute to counts, independently of rebuilds", () => {
  const diagnostics = new Diagnostics("", true);
  diagnostics.recordRecovery({ ...cold, fallback: "ambiguous-history" });
  diagnostics.recordRecovery({ ...cold, fallback: "rpc-failed" });
  for (let i = 0; i < 29; i++) diagnostics.recordRecovery({ ...cold, fallback: "directory-conflict", replayedMessages: i });
  diagnostics.recordRecovery({ route: "resume", matchedBy: "system-delta", replayedMessages: 0, historySeedSteps: 0 });
  diagnostics.recordRecovery({ route: "fork", matchedBy: "rewrite", replayedMessages: 2, historySeedSteps: 0 });
  diagnostics.recordRecovery({ route: "continue", matchedBy: "exact", replayedMessages: 0, historySeedSteps: 0 });
  const { recoveries, rebuilds } = diagnostics.status();
  assert.equal(rebuilds.count, 0);
  assert.equal(recoveries.count, 32);
  assert.deepEqual(recoveries.byRoute, { cold: 29, resume: 1, fork: 1, continue: 1 });
  assert.deepEqual(recoveries.byFallback, { "directory-conflict": 29 });
  assert.equal(recoveries.recent[0].replayedMessages, 0);
  assert.deepEqual(recoveries.recent.slice(-3).map(event => event.matchedBy), ["system-delta", "rewrite", "exact"]);
  Reflect.set(recoveries.recent[0], "fallback", "PRIVATE");
  assert.equal(diagnostics.status().recoveries.recent[0].fallback, "directory-conflict");
  diagnostics.reset();
  assert.equal(diagnostics.status().recoveries.count, 0);
});

test("the runtime recorder obeys enablement changes and never persists observations", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-recovery-diagnostics-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "diagnostics.json");
  const diagnostics = new Diagnostics(file);
  const runtime: { recordRecovery?: (value: RecoveryObservation) => void } = {};
  instrumentRuntime(runtime, diagnostics);
  runtime.recordRecovery?.(cold);
  assert.equal(diagnostics.status().recoveries.count, 0);
  diagnostics.configure(true);
  runtime.recordRecovery?.({ ...cold, fallback: "restore-failed" });
  runtime.recordRecovery?.({ ...cold, fallback: "rpc-failed" });
  assert.deepEqual(diagnostics.status().recoveries.byFallback, { "restore-failed": 1, "rpc-failed": 1 });
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")), { enabled: true });
  diagnostics.configure(false);
  runtime.recordRecovery?.(cold);
  assert.equal(diagnostics.status().recoveries.count, 0);
});
