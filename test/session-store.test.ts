import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { lock } from "proper-lockfile";
import { AcpSessionStore } from "../extension/runtime.mjs";
import * as sourceStore from "../extension/session-store.ts";

const record = (id: string) => ({ piSessionId: id, acpSessionId: id, acpModelId: "flash", cwd: "/synthetic",
  messageCount: 1, historyFingerprint: "digest", lastActive: Date.now(), ompCancelledCheckpoint: true });

test("conditional mapping removal preserves newer bindings and unrelated sessions", async () => fixture(async file => {
  const store = new AcpSessionStore(file);
  await store.save(record("chat")); await store.save(record("other"));
  await store.save({ ...record("chat"), acpSessionId: "new-binding" });
  assert.equal(await store.removeIfMatches("chat", "chat"), false);
  assert.equal((await store.get("chat"))?.acpSessionId, "new-binding");
  assert.equal(await store.removeIfMatches("chat", "new-binding"), true);
  assert.ok(await store.get("other"));
}));
async function fixture(run: (file: string) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-async-store-"));
  try { await run(path.join(root, "sessions.json")); }
  finally { await fs.rm(root, { recursive: true, force: true }); }
}

test("contended checkpoint lock yields to the event loop and persists before resolving", { skip: process.platform === "win32" }, async () => fixture(async file => {
  const release = await lock(file, { realpath: false });
  const store = new AcpSessionStore(file);
  let settled = false;
  const save = store.save(record("one")).then(() => { settled = true; });
  try {
    await delay(30);
    assert.equal(settled, false, "A timer runs while a competing process/instance holds the lock");
  } finally { await release(); }
  await save;
  assert.equal((await store.get("one"))?.historyFingerprint, "digest");
  assert.equal(JSON.parse(await fs.readFile(file, "utf8"))[0].ompCancelledCheckpoint, true);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
}));

test("separate processes merge records; ordered clear/remove cannot be overtaken by old writes", async () => fixture(async file => {
  const bundle = pathToFileURL(path.resolve("extension/runtime.mjs")).href;
  const script = `const {AcpSessionStore}=await import(${JSON.stringify(bundle)});
    const store=new AcpSessionStore(process.argv[1]); const prefix=process.argv[2];
    for(let i=0;i<6;i++) await store.save({piSessionId:prefix+i,acpSessionId:prefix+i,acpModelId:'flash',cwd:'/synthetic',messageCount:1,historyFingerprint:'digest',lastActive:Date.now()});
    await store.flush();`;
  const children = ["A", "B"].map(prefix => spawn(process.execPath, ["--input-type=module", "-e", script, file, prefix], { stdio: "ignore" }));
  const exits = children.map(child => once(child, "exit"));
  const a = new AcpSessionStore(file), b = new AcpSessionStore(file);
  await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).save(record("P" + i))));
  for (const result of await Promise.all(exits)) assert.equal(result[0], 0);
  assert.equal(JSON.parse(await fs.readFile(file, "utf8")).length, 18);
  const mutable = record("captured"), save = a.save(mutable);
  mutable.historyFingerprint = "changed after enqueue";
  await save;
  assert.equal((await b.get("captured"))?.historyFingerprint, "digest");
  const writes = [a.save(record("old")), b.remove("old"), a.clear(), b.save(record("new"))];
  await Promise.all(writes); await a.flush();
  assert.deepEqual(JSON.parse(await fs.readFile(file, "utf8")).map((value: any) => value.piSessionId), ["new"]);
}));

test("corrupt/failed registry writes preserve data, clean temporary files, and do not poison the queue", async () => fixture(async file => {
  const store = new AcpSessionStore(file);
  await fs.writeFile(file, "{corrupt");
  await assert.rejects(store.save(record("bad")));
  assert.equal(await fs.readFile(file, "utf8"), "{corrupt");
  await assert.rejects(store.clear(), /Invalid ACP session registry/);
  assert.equal(await fs.readFile(file, "utf8"), "{corrupt", "clear must not delete an unreadable registry");
  await fs.rm(file); await fs.mkdir(file);
  await assert.rejects(store.save(record("bad")));
  assert.deepEqual((await fs.readdir(path.dirname(file))).filter(name => name.endsWith(".tmp")), []);
  await fs.rm(file, { recursive: true });
  await store.save(record("recovered")); await store.flush();
  assert.ok(await store.get("recovered"));
}));

test("historic and replaceable checkpoint records read without migration", async () => fixture(async file => {
  const records = [
    record("unversioned"),
    { ...record("original"), ompCheckpointVersion: 1 },
    { ...record("replaceable"), ompCheckpointVersion: 2 },
  ];
  const original = JSON.stringify(records);
  await fs.writeFile(file, original);
  const store = new sourceStore.AcpSessionStore(file);
  for (const row of records) assert.deepEqual(await store.get(row.piSessionId), row);
  assert.equal(await fs.readFile(file, "utf8"), original);
}));

const base = {
  messageCount: 2, acpModelId: "flash", historyFingerprint: "a".repeat(64), conversationFingerprint: "b".repeat(64),
  expectedAssistantFingerprint: "c".repeat(64), expectedAssistantNormalized: "d".repeat(64),
};
const cancelled = () => ({
  ...record("chat"), messageCount: 4, ompCheckpointVersion: 2 as const, ompInFlight: false, ompExpectedAssistantHasOutput: false,
  ompCancelledHadOutput: false, ompForkUnconfirmed: true as const,
  ompForkEvidence: { kind: "cancelled-base" as const, messageId: "step-12", base: { ...base } },
});

test("fork checkpoints snapshot nested history at enqueue and preserve unconfirmed replacements independently", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  const row = cancelled();
  const pending = store.save(row);
  row.ompForkEvidence.base.messageCount = 77;
  row.ompForkEvidence.messageId = "step-42";
  await pending;
  assert.deepEqual((await store.get("chat"))?.ompForkEvidence, cancelled().ompForkEvidence);
  for (const ompInFlight of [true, false]) {
    await store.save({ ...row, ompInFlight, ompForkEvidence: undefined });
    assert.equal((await store.get("chat"))?.ompForkUnconfirmed, true);
  }
}));

test("inconsistent fork proofs make a registry unreadable rather than authorizing a fork", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  const row = cancelled();
  const completed = {
    ...row, ompCheckpointVersion: 1, ompCancelledCheckpoint: false, ompExpectedAssistantHasOutput: true,
    historyFingerprint: base.historyFingerprint, ompConversationFingerprint: base.conversationFingerprint,
    expectedAssistantFingerprint: base.expectedAssistantFingerprint, ompExpectedAssistantNormalized: base.expectedAssistantNormalized,
    ompForkEvidence: { kind: "completed", messageId: "step-0" },
  };
  await fs.writeFile(file, JSON.stringify([completed]));
  assert.deepEqual(await store.get("chat"), completed);
  for (const invalid of [
    ...[{ ompForkUnconfirmed: false }, { ompForkEvidence: null }, { ompInFlight: true }, { ompCancelledCheckpoint: false },
      { ompCheckpointVersion: undefined }, { ompCancelledHadOutput: true }, { ompExpectedAssistantHasOutput: true },
      { piSessionId: "chat:side:mixed:compact:summary" }].map(change => ({ ...row, ...change })),
    ...[{ messageCount: 1 }, { acpModelId: " " }, { extra: true }, { historyFingerprint: "A".repeat(64) },
      { expectedAssistantNormalized: null }, { conversationFingerprint: "" }, { expectedAssistantFingerprint: 1 }]
      .map(change => ({ ...row, ompForkEvidence: { ...row.ompForkEvidence, base: { ...base, ...change } } })),
    ...[{ messageId: "step-01" }, { extra: 1 }, { kind: "other" }, { base: undefined }]
      .map(change => ({ ...row, ompForkEvidence: { ...row.ompForkEvidence, ...change } })),
    ...[{ ompCancelledCheckpoint: true }, { ompExpectedAssistantHasOutput: false }, { ompExpectedAssistantNormalized: "" },
      { messageCount: 0 }, { acpModelId: "" }, { ompForkEvidence: { ...completed.ompForkEvidence, base } }]
      .map(change => ({ ...completed, ...change })),
    { ...row, ompForkEvidence: undefined, piSessionId: "chat:side:mixed:compact:summary" },
    { ...row, ompForkEvidence: undefined, ompCheckpointVersion: undefined },
  ]) {
    await fs.writeFile(file, JSON.stringify([invalid]));
    await assert.rejects(store.list(), /unsupported ACP session registry record/, JSON.stringify(invalid));
  }
}));

test("unknown or malformed individual records cannot be silently dropped by a write", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  for (const version of [3, "2", null]) {
    const original = JSON.stringify([record("valid"), { ...record("unknown"), ompCheckpointVersion: version }]);
    await fs.writeFile(file, original);
    await assert.rejects(store.get("valid"), /unsupported ACP session registry record/);
    await assert.rejects(store.save(record("new")), /unsupported ACP session registry record/);
    await assert.rejects(store.remove("valid"), /unsupported ACP session registry record/);
    assert.equal(await fs.readFile(file, "utf8"), original);
  }
}));

test("unknown directories and malformed delivery obligations cannot be erased by old single-head operations", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  for (const invalid of [
    { ompDirectory: { version: 2, revision: "future" } },
    { ompDirectory: { version: 1, active: {}, parked: [] } },
    { ompPendingDeliveries: [{ callId: "call", toolName: "read", resultFingerprint: "" }] },
  ]) {
    const bytes = JSON.stringify([{ ...record("chat"), ...invalid }]);
    await fs.writeFile(file, bytes);
    await assert.rejects(store.save(record("other")), /unsupported ACP session registry/);
    await assert.rejects(store.remove("chat"), /unsupported ACP session registry/);
    await assert.rejects(store.clear(), /unsupported ACP session registry/);
    assert.equal(await fs.readFile(file, "utf8"), bytes);
  }
}));

test("legacy revision covers the complete old record and the first commit migrates the restricted proof only once", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  const row = cancelled();
  const raw = JSON.stringify([row]);
  await fs.writeFile(file, raw);
  const legacy = (await store.readDirectory("chat"))!;
  const revision = legacy.ompDirectory!.revision;
  assert.deepEqual(legacy.ompDirectory!.active.legacy, row.ompForkEvidence);
  assert.deepEqual(legacy.ompDirectory!.active.anchors, []);
  assert.equal(await fs.readFile(file, "utf8"), raw);
  await fs.writeFile(file, JSON.stringify([{ ...row, lastActive: row.lastActive + 1 }]));
  const next = sourceStore.nextDirectory(legacy, row);
  assert.equal(await store.commitDirectory("chat", revision, next), "conflict");
  const changed = (await store.readDirectory("chat"))!;
  assert.equal(await store.commitDirectory("chat", changed.ompDirectory!.revision, sourceStore.nextDirectory(changed, row)), "committed");
  const [migrated] = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(migrated.ompForkEvidence, undefined);
  assert.deepEqual(migrated.ompDirectory.active.legacy, row.ompForkEvidence);
  assert.deepEqual((await store.get("chat"))?.ompForkEvidence, row.ompForkEvidence);
}));

test("a second writer cannot publish or remove from a stale snapshot, including across a save wrapper", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file), other = new sourceStore.AcpSessionStore(file);
  const first = sourceStore.nextDirectory(undefined, record("chat"));
  assert.equal(await store.commitDirectory("chat", undefined, first), "committed");
  const stale = sourceStore.nextDirectory(first, { ...record("chat"), acpSessionId: "stale" });
  const winner = sourceStore.nextDirectory(first, { ...record("chat"), acpSessionId: "winner" });
  const save = store.save.bind(store);
  store.save = row => save(row);
  assert.equal(await other.commitDirectory("chat", first.ompDirectory.revision, winner), "committed");
  assert.equal(await store.commitDirectory("chat", first.ompDirectory.revision, stale), "conflict");
  assert.equal(await store.commitDirectory("chat", undefined, stale), "conflict");
  assert.equal(await store.commitDirectory("chat", first.ompDirectory.revision, undefined), "conflict");
  assert.equal((await store.get("chat"))?.acpSessionId, "winner");
  assert.equal(await store.commitDirectory("chat", winner.ompDirectory.revision, undefined), "committed");
  assert.deepEqual(await store.listMappings(), []);
}));

test("session ownership excludes another process until the owner releases it", async () => fixture(async file => {
  const owner = new AcpSessionStore(file), release = await owner.acquireSessionLease("chat", () => {});
  const bundle = pathToFileURL(path.resolve("extension/runtime.mjs")).href;
  const script = `const {AcpSessionStore}=await import(${JSON.stringify(bundle)}); const s=new AcpSessionStore(process.argv[1]);
    try { const release=await s.acquireSessionLease('chat',()=>{}); await release(); process.exit(0); }
    catch(e) { if (!/already open/.test(e.message)) process.exit(2); process.exit(3); }`;
  const child = () => spawn(process.execPath, ["--input-type=module", "-e", script, file], { stdio: "ignore" });
  try { assert.equal((await once(child(), "exit"))[0], 3); } finally { await release(); }
  assert.equal((await once(child(), "exit"))[0], 0);
}));

test("ambiguous mappings never restore another OMP conversation's ACP session", async () => fixture(async file => {
  const store = new AcpSessionStore(file);
  await fs.writeFile(file, JSON.stringify([record("A"), { ...record("B"), acpSessionId: "A" }]));
  assert.equal(await store.get("A"), undefined);
  assert.equal(await store.get("B"), undefined);
  const before = await fs.readFile(file, "utf8");
  await assert.rejects(store.save({ ...record("A"), acpSessionId: "fresh-A" }), /ambiguous/);
  await store.removeMappings(await store.listMappings());
  assert.equal(await fs.readFile(file, "utf8"), before);
  assert.equal(await store.get("B"), undefined);
  await assert.rejects(store.save({ ...record("C"), acpSessionId: "A" }), /another OMP session/);
  assert.equal(await store.get("C"), undefined);
}));

test("duplicate records for one OMP identity force reconstruction instead of selecting the first record", async () => fixture(async file => {
  const store = new AcpSessionStore(file);
  await fs.writeFile(file, JSON.stringify([record("A"), { ...record("A"), acpSessionId: "other-A" }]));
  assert.equal(await store.get("A"), undefined);
}));

test("all same-directory stores notify when a session is replaced, removed, evicted or expired", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file), cleanupStore = new sourceStore.AcpSessionStore(file);
  const notices: unknown[][] = [];
  const stop = sourceStore.registerSessionStoreMutationObserver(path.join(path.dirname(file), "."), {
    onRemoved: (...args) => { notices.push(args); },
    onCleared: () => { notices.push(["clear"]); },
  });
  try {
    assert.equal(await store.save(record("chat")), true);
    assert.equal(await store.save(record("chat")), true);
    assert.deepEqual(notices.splice(0), [], "a same-ACP re-save does not retire the mapping");
    assert.equal(await store.save({ ...record("chat"), acpSessionId: "chat-v2" }), true);
    assert.deepEqual(notices.splice(0), [["chat"]]);
    assert.equal(await cleanupStore.removeIfMatches("chat", "unrelated-acp"), false);
    assert.deepEqual(notices.splice(0), []);
    assert.equal(await cleanupStore.removeIfMatches("chat", "chat-v2"), true);
    assert.deepEqual(notices.splice(0), [["chat"]]);
    await cleanupStore.remove("no-row");
    const expired = Date.now() - 31 * 24 * 60 * 60_000;
    await fs.writeFile(file, JSON.stringify([
      { ...record("oldest"), lastActive: expired - 1 },
      { ...record("expired"), lastActive: expired },
      ...Array.from({ length: 254 }, (_, i) => record(`new-${i}`)),
    ]));
    assert.equal(await cleanupStore.get("expired"), undefined);
    assert.equal(await store.save(record("newest")), true);
    assert.equal((await store.list()).some(row => row.piSessionId === "oldest"), false);
    assert.equal(await store.save({ ...record("self-evicted"), lastActive: expired - 2 }), false);
    assert.equal((await store.list()).some(row => row.piSessionId === "self-evicted"), false);
    await cleanupStore.clear();
    assert.deepEqual(notices, [
      ["no-row"],
      ["expired"],
      ["oldest"],
      ["self-evicted"],
      ["clear"],
    ]);
  } finally { stop(); }
  await cleanupStore.remove("after-detach");
  assert.equal(notices.some(([id]) => id === "after-detach"), false);
}));

test("a temporary summary cannot displace a foreground checkpoint from a full registry", async () => fixture(async file => {
  const now = Date.now();
  const records = Array.from({ length: 256 }, (_, index) => ({
    ...record(`foreground-${index}`), lastActive: now - (256 - index) * 1000,
  }));
  await fs.writeFile(file, JSON.stringify(records));
  const store = new AcpSessionStore(file);
  const summary = "foreground-255:side:mixed:compact:summary";
  assert.equal(await store.save({ ...record(summary), lastActive: now }), false);
  assert.deepEqual(await store.get("foreground-0"), records[0]);
  assert.equal(await store.get(summary), undefined, "retire the temporary row before evicting any foreground state");
}));
