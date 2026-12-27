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
  try {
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
  } finally {
    await Promise.all(children.map(async (child, i) => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await exits[i]!.catch(() => {});
      }
    }));
  }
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

test("legacy IDs coexist with a restorable main route and gain a branch directory only on commit", async () => fixture(async file => {
  const main = record("chat"), legacy = record("chat:compact:once"), other = record("compact:old");
  const raw = JSON.stringify([legacy, main, other]);
  await fs.writeFile(file, raw);
  const store = new sourceStore.AcpSessionStore(file);
  assert.equal((await store.readDirectory("chat"))?.acpSessionId, "chat");
  const previous = await store.readDirectory(legacy.piSessionId);
  assert.ok(previous?.ompDirectory);
  assert.equal(await fs.readFile(file, "utf8"), raw);
  const branch = sourceStore.nextDirectory(previous, { ...legacy, acpSessionId: "branch" });
  assert.equal(await store.commitDirectory(legacy.piSessionId, previous.ompDirectory.revision, branch), "committed");
  const reopened = new sourceStore.AcpSessionStore(file);
  assert.deepEqual(await reopened.get("chat"), main);
  assert.deepEqual(await reopened.get("compact:old"), other);
  const saved = await reopened.get(legacy.piSessionId);
  assert.equal(saved?.acpSessionId, "branch");
  assert.equal(saved?.ompDirectory?.parked[0]?.acpSessionId, legacy.acpSessionId);
}));

test("an unconfirmed fork marker survives checkpoint updates and requires a versioned checkpoint", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  const row = { ...record("chat:compact:branch"), ompCheckpointVersion: 2 as const, ompForkUnconfirmed: true as const };
  for (const ompInFlight of [true, false]) {
    await store.save({ ...row, ompInFlight });
    assert.equal((await store.get(row.piSessionId))?.ompForkUnconfirmed, true);
  }
  for (const change of [{ ompForkUnconfirmed: false }, { ompCheckpointVersion: undefined }]) {
    await fs.writeFile(file, JSON.stringify([{ ...row, ...change }]));
    await assert.rejects(store.list(), /unsupported ACP session registry record/);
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

test("old single-head records ignore obsolete fork metadata but still detect concurrent checkpoint changes", async () => fixture(async file => {
  const store = new sourceStore.AcpSessionStore(file);
  const row = { ...record("chat"), ompCheckpointVersion: 2 as const, ompCancelledHadOutput: false };
  const old = { ...row, ompForkEvidence: { kind: "cancelled-base", messageId: "step-12" } };
  const raw = JSON.stringify([old]);
  await fs.writeFile(file, raw);
  assert.deepEqual(await store.get("chat"), row);
  const previous = (await store.readDirectory("chat"))!;
  const revision = previous.ompDirectory!.revision;
  assert.deepEqual(previous.ompDirectory!.active.anchors, []);
  assert.equal(await fs.readFile(file, "utf8"), raw);

  await fs.writeFile(file, JSON.stringify([{ ...old, lastActive: row.lastActive + 1 }]));
  const next = sourceStore.nextDirectory(previous, row);
  assert.equal(await store.commitDirectory("chat", revision, next), "conflict");
  const changed = (await store.readDirectory("chat"))!;
  assert.equal(await store.commitDirectory("chat", changed.ompDirectory!.revision, sourceStore.nextDirectory(changed, changed)), "committed");
  const [migrated] = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(migrated.lastActive, row.lastActive + 1);
  assert.equal(migrated.ompForkEvidence, undefined);
  assert.equal(migrated.ompDirectory.active.legacy, undefined);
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
  const spawned: Array<{ child: ReturnType<typeof spawn>; exited: Promise<unknown[]> }> = [];
  const child = () => {
    const proc = spawn(process.execPath, ["--input-type=module", "-e", script, file], { stdio: "ignore" });
    const entry = { child: proc, exited: once(proc, "exit") };
    spawned.push(entry);
    return entry.exited;
  };
  try {
    try { assert.equal((await child())[0], 3); } finally { await release(); }
    assert.equal((await child())[0], 0);
  } finally {
    await Promise.all(spawned.map(async ({ child: proc, exited }) => {
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await exited.catch(() => {});
      }
    }));
  }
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

test("a full registry evicts the least recent eligible checkpoint regardless of routing ID", async () => fixture(async file => {
  const now = Date.now();
  const records = Array.from({ length: 256 }, (_, index) => ({
    ...record(`foreground-${index}`), lastActive: now - (256 - index) * 1000,
  }));
  await fs.writeFile(file, JSON.stringify(records));
  const store = new AcpSessionStore(file);
  const newest = { ...record("foreground-255:compact:branch"), lastActive: now };
  assert.equal(await store.save(newest), true);
  assert.equal(await store.get("foreground-0"), undefined);
  assert.deepEqual(await store.get("foreground-255"), records[255]);
  assert.deepEqual(await store.get(newest.piSessionId), newest);
}));
