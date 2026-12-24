import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import afs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { SessionCleanup, saveCleanupPolicy } from "../extension/session-cleanup.ts";
import { AcpSessionStore } from "../extension/session-store.ts";
import { findSources, sourceId } from "../extension/omp-session-source.ts";
import { TierConnection } from "../extension/tier-connection.ts";

// Session cleanup exercises POSIX process and file-lock semantics. Windows coverage lives in the marketplace and packed-tarball jobs.
const testPosix = process.platform === "win32" ? test.skip : test;

function fixture(t: any) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-acp-cleanup-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 1_000_000;
  const living = new Set([process.pid, 987654]);
  const acp = path.join(root, "acp");
  fs.mkdirSync(path.join(acp, "conversations"), { recursive: true });
  const create = () => new SessionCleanup(path.join(root, "state"), acp, () => now, pid => living.has(pid));
  const cleaner = create();
  function session() {
    const id = randomUUID();
    for (const suffix of [".db", ".meta", ".db-wal", ".db-shm", ".db-journal"]) fs.writeFileSync(path.join(acp, "conversations", id + suffix), "fixture");
    fs.mkdirSync(path.join(acp, "brain", id, "mcp"), { recursive: true });
    fs.writeFileSync(path.join(acp, "brain", id, "mcp", "tool.json"), "{}");
    return id;
  }
  const exists = (id: string) => fs.existsSync(path.join(acp, "conversations", `${id}.db`));
  return { root, acp, cleaner, create, session, exists, living, advance: (days: number) => { now += days * 86_400_000; } };
}

async function trackedSource(f: any, id: string) {
  const root = path.join(f.root, "sessions"), file = path.join(root, "workspace", "chat.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "omp-chat" }) + "\n");
  const mappingFile = path.join(f.root, "state", "sessions.json");
  fs.writeFileSync(mappingFile, JSON.stringify([{ piSessionId: "omp-chat", acpSessionId: id, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "test", lastActive: Date.now() }]));
  await f.cleaner.trackSource("omp-chat", file);
  return { root, file, mappingFile };
}

async function branchFixture(t: Parameters<typeof fixture>[0]) {
  const f = fixture(t);
  const active = f.session(), parked = f.session(), other = f.session();
  const file = path.join(f.root, "state/sessions.json");
  const store = new AcpSessionStore(file);
  const now = Date.now();
  const branch = (acpSessionId: string) => ({
    acpSessionId, acpModelId: "flash", messageCount: 1, historyFingerprint: "a".repeat(64),
    lastActive: now, ompCheckpointVersion: 2 as const, ompInFlight: false,
  });
  const history = { generation: 0, lastUsed: now, anchors: [] };
  const record = {
    piSessionId: "chat", cwd: f.root, ...branch(active),
    ompDirectory: { version: 1 as const, revision: randomUUID(), active: history,
      parked: [{ ...branch(parked), history }, { ...branch(other), history }] },
  };
  for (const id of [active, parked, other]) await f.cleaner.release(await f.cleaner.acquire(id, true, 987654));
  assert.equal(await store.commitDirectory("chat", undefined, record), "committed");
  return { ...f, active, parked, other, store, record };
}

testPosix("parked branches survive confirmation and are never treated as retired by a directory swap", async t => {
  const f = await branchFixture(t);
  await f.cleaner.retire("sid:chat", f.parked);
  await f.cleaner.confirm("sid:chat", f.active);
  assert.equal(f.cleaner.status().mapped, 3);
  assert.ok(f.exists(f.parked));
  await f.store.removeMappings((await f.store.listMappings()).filter(m => m.acpSessionId === f.parked));
  await f.cleaner.collect();
  assert.ok(f.exists(f.parked), "confirmation while mapped must not authorize later physical deletion");
});

testPosix("balanced cleanup expires each idle parked branch without promoting a sibling or losing pending deliveries", async t => {
  const f = await branchFixture(t);
  const directory = f.record.ompDirectory;
  const pending = { ...directory.parked[1]!, ompPendingDeliveries: [
    { callId: "call", toolName: "read", resultFingerprint: "b".repeat(64) },
  ] };
  assert.equal(await f.store.commitDirectory("chat", directory.revision, {
    ...f.record, ompDirectory: { ...directory, revision: randomUUID(), parked: [directory.parked[0]!, pending] },
  }), "committed");
  f.cleaner.configure("balanced", 1);
  f.advance(2);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(f.parked), false);
  assert.ok(f.exists(f.active));
  assert.ok(f.exists(f.other));
  assert.equal((await f.store.get("chat"))?.acpSessionId, f.active);
});

testPosix("final release covers the whole directory, but leased branches retain their mapping until safe", async t => {
  const f = await branchFixture(t);
  const token = await f.cleaner.acquire(f.parked, false, 987654);
  await f.cleaner.releaseSession("chat");
  await f.cleaner.stop();
  assert.equal(f.exists(f.other), false);
  assert.ok(f.exists(f.parked));
  assert.equal((await f.store.get("chat"))?.acpSessionId, f.active);
  await f.create().release(token);
  assert.deepEqual(await f.store.list(), []);
  for (const id of [f.active, f.parked, f.other]) assert.equal(f.exists(id), false);
});

testPosix("a verified deleted journal retires all owned members in a single directory revision", async t => {
  const f = await branchFixture(t);
  const journal = path.join(f.root, "sessions", "chat.jsonl");
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, JSON.stringify({ type: "session", id: "chat" }) + "\n");
  await f.cleaner.trackSource("chat", journal);
  fs.unlinkSync(journal);
  assert.equal(await f.cleaner.collect(), 0);
  f.advance(61 / 86400);
  assert.equal(await f.create().collect(), 3);
  assert.deepEqual(await f.store.list(), []);
});

testPosix("deleted OMP source removes its mapping and owned ACP files only after two checks and lease release", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  const source = await trackedSource(f, id);
  fs.unlinkSync(source.file);
  f.advance(1); await f.cleaner.collect(); assert.ok(f.exists(id), "live lease protects deleted source");
  await f.cleaner.release(token); assert.ok(f.exists(id), "first missing observation only");
  f.advance(30 / 86400); await f.cleaner.collect(); assert.ok(f.exists(id), "less than one minute");
  f.advance(31 / 86400); assert.equal(await f.create().collect(), 1, "observation survives process restart");
  assert.equal(f.exists(id), false); assert.equal(fs.existsSync(source.mappingFile), false);
});

testPosix("closing, moving, restoring or unmounting an OMP source never proves deletion", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  const source = await trackedSource(f, id);
  await f.cleaner.release(token); f.advance(10); await f.cleaner.collect(); assert.ok(f.exists(id));
  const moved = path.join(source.root, "other", "renamed.jsonl");
  fs.mkdirSync(path.dirname(moved)); fs.renameSync(source.file, moved);
  await f.cleaner.collect(); f.advance(1); await f.cleaner.collect(); assert.ok(f.exists(id), "search finds moved header id");
  fs.unlinkSync(moved); await f.cleaner.collect();
  fs.writeFileSync(moved, JSON.stringify({ type: "session", id: "omp-chat" }) + "\n");
  f.advance(1); await f.cleaner.collect(); assert.ok(f.exists(id), "restoration cancels pending deletion");
  fs.renameSync(source.root, source.root + "-offline");
  f.advance(1); await f.cleaner.collect(); assert.ok(f.exists(id), "missing volume/root fails closed");
  assert.ok(fs.existsSync(source.mappingFile));
});

testPosix("off preserves deleted OMP sources and malformed relocation scans stay conservative", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  const source = await trackedSource(f, id);
  f.cleaner.configure("off"); fs.unlinkSync(source.file); await f.cleaner.release(token);
  f.advance(10); await f.cleaner.collect(); assert.ok(f.exists(id)); assert.ok(fs.existsSync(source.mappingFile));
  f.cleaner.configure("conservative");
  fs.writeFileSync(path.join(source.root, "broken.jsonl"), "not-json");
  await f.cleaner.collect(); f.advance(10); await f.cleaner.collect(); assert.ok(f.exists(id));
  assert.equal(f.cleaner.status().failures, 0, "an unreadable journal is not a scan failure");
});

testPosix("deleted-source reconciliation recovers after mapping removal without losing ownership proof", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  const source = await trackedSource(f, id);
  fs.unlinkSync(source.file); await f.cleaner.release(token);
  // Simulate the cross-file crash boundary: source evidence is durable, the
  // mapping disappeared, but the registry's deletion flag was not committed.
  fs.unlinkSync(source.mappingFile);
  f.advance(61 / 86400);
  assert.equal(await f.create().collect(), 1); assert.equal(f.exists(id), false);
});

testPosix("an old mapping without a verified journal source is never inferred deleted", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  fs.writeFileSync(path.join(f.root, "state", "sessions.json"), JSON.stringify([{
    piSessionId: "unknown", acpSessionId: id, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now(),
  }]));
  await f.cleaner.release(token); f.advance(100); await f.cleaner.collect();
  assert.ok(f.exists(id));
  assert.equal(f.cleaner.status().mapped, 1, "A valid legacy mapping is protected without deletion-source evidence");
  assert.equal(f.cleaner.status().failures, 0);
});

testPosix("conservative cleanup waits for successful replacement AND old process release", async t => {
  const f = fixture(t); const old = f.session(), next = f.session();
  const lease = await f.cleaner.acquire(old, true, 987654);
  await f.cleaner.retire("sid:chat", old);
  await f.cleaner.release(lease);
  assert.ok(f.exists(old), "failed/uncompleted replacement must preserve old data");
  const secondLease = await f.cleaner.acquire(old, false, 987654);
  await f.cleaner.confirm("sid:chat", next);
  assert.ok(f.exists(old), "live old connection must block removal");
  await f.cleaner.release(secondLease);
  assert.equal(f.exists(old), false);
  assert.equal(fs.existsSync(path.join(f.acp, "brain", old)), false);
  assert.ok(f.exists(next));
  assert.deepEqual(fs.readdirSync(path.join(f.acp, "conversations")).sort(), [".db", ".db-journal", ".db-shm", ".db-wal", ".meta"].map(s => next + s).sort());
});

testPosix("immediate resume retries deferred new-session ownership without downgrading the cleanup lease", async t => {
  const f = fixture(t), id = f.session();
  const acquire = f.cleaner.acquire.bind(f.cleaner);
  const ownership: boolean[] = [];
  t.mock.method(f.cleaner, "acquire", async (...args: Parameters<SessionCleanup["acquire"]>) => {
    ownership.push(args[1]);
    if (args[1] && ownership.length <= 2) throw new Error("Cleanup ledger temporarily unavailable");
    return acquire(...args);
  });
  const connection = new TierConnection({
    cwd: f.root, command: process.execPath, ompCleanup: f.cleaner,
    args: ["-e", `
      const { createInterface } = require("node:readline");
      createInterface({ input: process.stdin }).on("line", line => {
        const { id, method, params } = JSON.parse(line);
        const sessionId = process.argv[1];
        const result = method === "initialize" ? { protocolVersion: params.protocolVersion }
          : method === "session/new" ? { sessionId }
          : method === "session/resume" && params.sessionId === sessionId
            ? { availableCommands: [{ name: "resumed", description: "resumed" }] } : null;
        console.log(JSON.stringify(result === null
          ? { jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }
          : { jsonrpc: "2.0", id, result }));
      });
    `, id],
  });
  try {
    assert.equal((await connection.newSession(f.root)).sessionId, id);
    const resumed = await connection.resumeSession(id, f.root);
    assert.equal(resumed.availableCommands?.[0]?.name, "resumed", "the RPC still succeeds while registration is deferred");
    assert.deepEqual(ownership, [true, true], "both registration attempts must preserve ownership");

    await connection.resumeSession(id, f.root);
    await connection.resumeSession(id, f.root);
    assert.deepEqual(ownership, [true, true, true], "a successful acquisition clears the deferred registration");
    f.living.add(connection.process.pid!);
    await f.cleaner.collect();
    assert.equal(f.cleaner.status().owned, 1, "the durable ledger recognizes the resumed session as adapter-owned");
    assert.equal(f.cleaner.status().active, 1, "the resumed session has a live lease");
  } finally {
    await connection.close();
    await f.cleaner.stop();
  }
});

testPosix("off defers even confirmed superseded data; switching back retries", async t => {
  const f = fixture(t); f.cleaner.configure("off"); const id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.retire("chat", id); await f.cleaner.confirm("chat", randomUUID()); await f.cleaner.release(token);
  assert.ok(f.exists(id));
  f.cleaner.configure("conservative"); assert.equal(await f.cleaner.collect(), 1);
});

testPosix("idle/resumable sessions survive conservative mode; timeout uses configured last activity", async t => {
  const f = fixture(t); const id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token);
  f.advance(100); assert.equal(await f.cleaner.collect(), 0);
  f.cleaner.configure("timeout", 7); await f.cleaner.touch(id);
  f.advance(6); assert.equal(await f.cleaner.collect(), 0);
  f.advance(1); assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(id), false);
});

testPosix("independent instances share leases; parent OR server process protects a session", async t => {
  const f = fixture(t); const id = f.session();
  await f.cleaner.acquire(id, true, 987654);
  const peer = f.create(); peer.configure("timeout", 1); f.advance(2);
  f.living.delete(process.pid); assert.equal(await peer.collect(), 0, "surviving supervisor still protects data");
  f.living.add(process.pid); f.living.delete(987654); assert.equal(await peer.collect(), 0, "live OMP still protects data");
  f.living.delete(process.pid); assert.equal(await peer.collect(), 1);
});

testPosix("unregistered and resumed legacy sessions are never adopted for deletion", async t => {
  const f = fixture(t); const unregistered = f.session(), legacy = f.session();
  const token = await f.cleaner.acquire(legacy, false, 987654); await f.cleaner.release(token);
  await f.cleaner.retire("chat", legacy); await f.cleaner.confirm("chat", randomUUID());
  f.cleaner.configure("timeout", 1); f.advance(100); await f.cleaner.collect();
  assert.ok(f.exists(unregistered)); assert.ok(f.exists(legacy));
});

testPosix("only matching OMP replacement group can confirm retirement; cancelled replacement cannot confirm itself", async t => {
  const f = fixture(t); const id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.retire("chat-A", id); await f.cleaner.release(token);
  await f.cleaner.confirm("chat-B", randomUUID()); await f.cleaner.confirm("chat-A", id);
  assert.ok(f.exists(id)); await f.cleaner.confirm("chat-A", randomUUID()); assert.equal(f.exists(id), false);
});

testPosix("symlinked artifacts or parent directories preserve all session files and external data", async t => {
  const f = fixture(t); const id = f.session();
  const external = path.join(f.root, "keep.txt"); fs.writeFileSync(external, "keep");
  fs.symlinkSync(external, path.join(f.acp, "brain", id, "link"));
  const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.retire("chat", id); await f.cleaner.confirm("chat", randomUUID()); await f.cleaner.release(token);
  assert.ok(f.exists(id)); assert.equal(fs.readFileSync(external, "utf8"), "keep");
  fs.unlinkSync(path.join(f.acp, "brain", id, "link"));
  fs.renameSync(path.join(f.acp, "conversations"), path.join(f.root, "external-conversations"));
  fs.symlinkSync(path.join(f.root, "external-conversations"), path.join(f.acp, "conversations"));
  assert.equal(await f.cleaner.collect(), 0); assert.ok(f.exists(id));
});

testPosix("invalid UUID/settings, corrupted registry, and busy locks fail closed", async t => {
  const f = fixture(t);
  await assert.rejects(async () => await f.cleaner.acquire("../../credentials", true, 987654));
  for (const days of [0, NaN, 4000]) assert.throws(() => f.cleaner.configure("timeout", days));
  assert.throws(() => f.cleaner.configure("typo" as any));
  const id = f.session(); const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  fs.mkdirSync(file + ".lock");
  assert.equal(await f.cleaner.collect(), 0);
  await assert.rejects(async () => await f.cleaner.acquire(id, false, 987654));
  fs.rmdirSync(file + ".lock"); fs.writeFileSync(file, "broken");
  assert.equal(await f.cleaner.collect(), 0); assert.ok(f.exists(id));
});

testPosix("throttled touch skips redundant disk writes within throttle window and flushes before collect", async t => {
  const f = fixture(t);
  f.cleaner.configure("timeout", 1);
  const id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.release(token);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  f.advance(0.0001); // ~8.64 seconds (< 60s throttle window)
  fs.mkdirSync(file + ".lock");
  // Within throttle window, touch() updates in-memory pendingTouches without acquiring disk lock
  await f.cleaner.touch(id);
  fs.rmdirSync(file + ".lock");
  // Advance just short of 1 day from the throttled touch; collect() flushes pendingTouches so session survives
  f.advance(0.99995);
  assert.equal(await f.cleaner.collect(), 0);
  assert.ok(f.exists(id));
  f.advance(0.0002);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(id), false);
});

testPosix("quota warns in conservative mode; timeout evicts only idle unmapped owned data after grace", async t => {
  const f = fixture(t), mapped = f.session(), active = f.session(), orphan = f.session(), foreign = f.session(), unknown = f.session();
  for (const id of [mapped, orphan]) { const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token); }
  await f.cleaner.acquire(active, true, 987654);
  const token = await f.cleaner.acquire(foreign, false, 987654); await f.cleaner.release(token);
  fs.writeFileSync(path.join(f.root, "state/sessions.json"), JSON.stringify([{
    piSessionId: "mapped", acpSessionId: mapped, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now(),
  }]));
  f.cleaner.budget(1, 1);
  assert.equal(await f.cleaner.collect(), 0); assert.equal(f.cleaner.status().overBudget, true);
  f.cleaner.configure("timeout", 100); f.advance(2);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(orphan), false);
  for (const id of [mapped, active, foreign, unknown]) assert.ok(f.exists(id));
  assert.equal(f.cleaner.status().overBudget, true, "Protected sessions can exceed a soft budget");
});

testPosix("confirmed cleanup is batched and lifecycle lock failures are retried without adopting data", async t => {
  const f = fixture(t); f.cleaner.configure("off");
  const ids = Array.from({ length: 5 }, () => f.session());
  for (const id of ids) { const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.retire("batch", id); await f.cleaner.release(token); }
  await f.cleaner.confirm("batch", randomUUID());
  saveCleanupPolicy(f.cleaner.policyPath, { mode: "conservative", idleDays: 7, batchSize: 2 });
  assert.equal(await f.cleaner.collect(), 2); assert.equal(f.cleaner.status().deferred, 3);
  assert.equal(await f.cleaner.collect(), 2); assert.equal(await f.cleaner.collect(), 1);
  const id = f.session(), token = await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state"), file = path.join(state, fs.readdirSync(state).find(f => f.startsWith("cleanup-sessions-"))!);
  fs.mkdirSync(file + ".lock");
  await assert.rejects(f.cleaner.retire("retry", id));
  assert.equal(f.cleaner.status().pendingLifecycleUpdates, 1); fs.rmdirSync(file + ".lock");
  await f.cleaner.collect(); assert.equal(f.cleaner.status().pendingLifecycleUpdates, 0);
  await f.cleaner.confirm("retry", randomUUID()); await f.cleaner.release(token); assert.equal(f.exists(id), false);
});

testPosix("a cleanup commit preserves notes appended during its final write", async t => {
  const f = fixture(t);
  const id = f.session();
  const started = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const originalWriteFile = afs.writeFile;
  afs.writeFile = async (...args: Parameters<typeof afs.writeFile>) => {
    const file = args[0];
    if (typeof file === "string" && file.startsWith(path.join(f.root, "state", "cleanup-sessions-")) && file.endsWith(".tmp")) {
      started.resolve();
      await resume.promise;
    }
    return originalWriteFile(...args);
  };
  try {
    const acquisition = f.cleaner.acquire(id, true, 987654);
    await started.promise;
    f.cleaner.noteStoreRetired("sid:replacement", id);
    f.cleaner.noteStoreDiscarded(id);
    const pendingFlush = f.cleaner.flushStoreNotes();
    resume.resolve();
    await acquisition;
    await pendingFlush;
    const filename = fs.readdirSync(path.join(f.root, "state"))
      .find(name => name.startsWith("cleanup-sessions-") && name.endsWith(".json"));
    assert.ok(filename);
    const registry = JSON.parse(await afs.readFile(path.join(f.root, "state", filename), "utf8"));
    const record = registry.sessions.find(entry => entry.id === id);
    assert.equal(record?.replaced, true, "the later discard note must be persisted by the queued flush");
    assert.equal(record?.confirmedAt, 1_000_000);
    assert.match(record?.retiredFor ?? "", /^[a-f0-9]{64}$/u, "the later retirement note must not be deleted by the first commit");
    await f.cleaner.stop();
  } finally {
    resume.resolve();
    afs.writeFile = originalWriteFile;
  }
});

testPosix("malformed mappings block deletion and asynchronous directory inspection yields to timers", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token);
  f.cleaner.configure("timeout", 1); f.advance(2);
  fs.writeFileSync(path.join(f.root, "state/sessions.json"), "broken");
  assert.equal(await f.cleaner.collect(), 0); assert.ok(f.exists(id));
  fs.unlinkSync(path.join(f.root, "state/sessions.json"));
  for (let i = 0; i < 100; i++) fs.writeFileSync(path.join(f.acp, "brain", id, String(i)), "fixture");
  let tick = false; const timer = setTimeout(() => { tick = true; }, 0);
  assert.equal(await f.cleaner.collect(), 1); clearTimeout(timer); assert.equal(tick, true);
});

testPosix("a competing process acquires its lease while cleanup is still walking session sizes", async t => {
  const f = fixture(t), id = f.session();
  saveCleanupPolicy(f.cleaner.policyPath, { mode: "off", idleDays: 7 });
  await f.cleaner.release(await f.cleaner.acquire(id, true, 987654));
  type Inspection = { inspect(file: string): Promise<number> };
  const internal = f.cleaner as unknown as Inspection, inspect = internal.inspect;
  const entered = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  internal.inspect = async file => { entered.resolve(); await gate.promise; return inspect.call(f.cleaner, file); };
  const collected = f.cleaner.collect();
  await entered.promise;
  // The child shares only the registry file: it has its own module state, so it
  // contends like another OMP process instead of queueing on this process's
  // transaction chain.
  const bundledPeer = fileURLToPath(new URL("./fixtures/cleanup-peer-acquire.mjs", import.meta.url));
  const peerArgs = [path.join(f.root, "state"), f.acp, id];
  const peer = fs.existsSync(bundledPeer)
    ? spawn(process.execPath, [bundledPeer, ...peerArgs], { stdio: ["ignore", "pipe", "pipe"] })
    : spawn("bun", [path.resolve("test/fixtures/cleanup-peer-acquire.ts"), ...peerArgs], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(peer, "exit");
  let lease = "", failure = "";
  peer.stdout.setEncoding("utf8").on("data", (chunk: string) => { lease += chunk; });
  peer.stderr.setEncoding("utf8").on("data", (chunk: string) => { failure += chunk; });
  let token: string | undefined;
  try {
    await exited;
    assert.equal(peer.exitCode, 0, `peer acquire failed with ${lease.trim() || failure.trim()}`);
    token = lease.trim();
    assert.match(token, /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i, "the peer holds a real lease");
    const state = path.join(f.root, "state");
    const registry = path.join(state, fs.readdirSync(state).find(name => name.startsWith("cleanup-sessions-"))!);
    assert.match(fs.readFileSync(registry, "utf8"), new RegExp(token), "the lease is persisted at the registry path while traversal stays blocked");
  } finally {
    gate.resolve();
    await collected;
    if (peer.exitCode === null && peer.signalCode === null) peer.kill("SIGKILL");
    await exited.catch(() => {});
    if (token) await f.cleaner.release(token);
  }
  assert.equal(f.cleaner.status().ownedBytes, 37, "unlocked measurement retains the five conversation files and tool.json bytes");
});

testPosix("malformed individual mapping records preserve every cleanup candidate", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.release(token);
  f.cleaner.configure("timeout", 1); f.advance(2);
  const file = path.join(f.root, "state/sessions.json");
  for (const record of [{}, { piSessionId: "chat" }, { piSessionId: "chat", acpSessionId: 42 }, null]) {
    fs.writeFileSync(file, JSON.stringify([record]));
    assert.equal(await f.cleaner.collect(), 0);
    assert.ok(f.exists(id), "Uncertain mappings must block deletion");
  }
});

testPosix("cleanup forgets activity entries after unowned lease records are removed", async t => {
  const f = fixture(t);
  for (let i = 0; i < 8; i++) {
    const token = await f.cleaner.acquire(randomUUID(), false, 987654);
    await f.cleaner.release(token);
  }
  assert.equal((f.cleaner as any).touched.size, 0);
});

testPosix("balanced preset keeps existing modes and explicit budgets, and validates recovery retention", t => {
  const f = fixture(t);
  assert.equal(f.cleaner.status().mode, "conservative");
  f.cleaner.configure("timeout", 0.5);
  f.cleaner.configure("balanced");
  assert.equal(f.cleaner.status().idleDays, 7);
  assert.equal(f.cleaner.status().recoveryDays, 1);
  assert.equal(f.cleaner.status().maxSessions, 50);
  assert.equal(f.cleaner.status().maxBytes, 512 * 1024 * 1024);
  f.cleaner.budget(0, 123);
  f.cleaner.configure("balanced", 14);
  assert.equal(f.cleaner.status().maxSessions, 0);
  assert.equal(f.cleaner.status().maxBytes, 123);
  assert.equal(f.cleaner.status().idleDays, 14);
  for (const recoveryDays of [0, -1, NaN, 3651]) {
    assert.throws(() => saveCleanupPolicy(f.cleaner.policyPath, { mode: "balanced", idleDays: 7, recoveryDays }), /recoveryDays/);
  }
});

testPosix("balanced reclaims mapped and orphaned conversations only after the full idle window", async t => {
  const f = fixture(t), idle = f.session(), orphan = f.session(), leased = f.session(), unknown = f.session();
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  const idleToken = await f.cleaner.acquire(idle, true, 987654);
  const orphanToken = await f.cleaner.acquire(orphan, true, 987654);
  const leasedToken = await f.cleaner.acquire(leased, true, 987654);
  for (const [piSessionId, acpSessionId] of [["idle-chat", idle], ["leased-chat", leased]]) await store.save({
    piSessionId, acpSessionId, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "test", lastActive: Date.now(),
  });
  await f.cleaner.release(idleToken); await f.cleaner.release(orphanToken);
  f.cleaner.configure("balanced");
  f.advance(6.99);
  assert.equal(await f.cleaner.collect(), 0, "Mapped and orphaned history survives until the full idle window ends");
  assert.equal((await store.get("idle-chat"))?.acpSessionId, idle);
  f.advance(0.01);
  assert.equal(await f.cleaner.collect(), 2);
  assert.equal(f.exists(idle), false); assert.equal(f.exists(orphan), false);
  assert.equal(await store.get("idle-chat"), undefined, "The stale mapping is removed before its files");
  assert.equal(f.cleaner.status().removedMapped, 1);
  assert.equal(f.cleaner.status().reclaimedBytes, 74);
  assert.ok(f.exists(leased), "A live lease protects mapped history regardless of idle time");
  assert.equal(await f.cleaner.release(leasedToken), 1, "The last user releasing starts normal idle accounting");
  assert.equal(f.exists(leased), false);
  assert.ok(f.exists(unknown));
});

testPosix("conservative and timeout modes never reclaim mapped history", async t => {
  const f = fixture(t), id = f.session();
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  const token = await f.cleaner.acquire(id, true, 987654);
  await store.save({ piSessionId: "chat", acpSessionId: id, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() });
  await f.cleaner.release(token);
  f.advance(100);
  assert.equal(await f.cleaner.collect(), 0, "Conservative keeps mapped conversations");
  f.cleaner.configure("timeout", 1);
  assert.equal(await f.cleaner.collect(), 0, "Timeout keeps mapped conversations");
  f.cleaner.configure("balanced");
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(await store.get("chat"), undefined); assert.equal(f.exists(id), false);
});

testPosix("soft quota pressure stops reclaiming orphans when the budget is met", async t => {
  const f = fixture(t);
  const ids = [f.session(), f.session(), f.session()];
  for (const id of ids) await f.cleaner.release(await f.cleaner.acquire(id, true, 987654));
  saveCleanupPolicy(f.cleaner.policyPath, { mode: "balanced", idleDays: 7, maxSessions: 2, orphanGraceDays: 1 });
  f.advance(2);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(ids.filter(f.exists).length, 2);
  assert.equal(f.cleaner.status().overBudget, false);
});

testPosix("balanced replacement recovery survives restart, repeated confirmations and quota pressure", async t => {
  const f = fixture(t), id = f.session();
  f.cleaner.configure("balanced"); f.cleaner.budget(0, 1);
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.retire("chat", id); await f.cleaner.confirm("chat", randomUUID());
  await f.cleaner.release(token);
  assert.ok(f.exists(id)); assert.equal(f.cleaner.status().retainedForRecovery, 1);
  f.advance(0.75); await f.cleaner.confirm("chat", randomUUID());
  f.advance(0.25); assert.equal(await f.create().collect(), 1, "Repeated confirmations must not extend retention indefinitely");
  assert.equal(f.exists(id), false);
});

testPosix("explicit final release unmaps only owned one-shot state and balanced mode keeps a recovery copy", async t => {
  const f = fixture(t), id = f.session(), main = f.session();
  f.cleaner.configure("balanced");
  const token = await f.cleaner.acquire(id, true, 987654);
  const mainToken = await f.cleaner.acquire(main, true, 987654);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  for (const [piSessionId, acpSessionId] of [["side", id], ["main", main]]) await store.save({
    piSessionId, acpSessionId, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "test", lastActive: Date.now(),
  });
  await f.cleaner.releaseSession("side"); await f.cleaner.collect();
  assert.equal((await store.get("side"))?.acpSessionId, id, "Live users keep the mapping until teardown completes");
  assert.equal((await store.get("main"))?.acpSessionId, main);
  f.advance(2); assert.equal(await f.cleaner.collect(), 0, "Live users override disposable eligibility");
  await f.cleaner.release(token); assert.equal(f.exists(id), false);
  assert.equal(await store.get("side"), undefined);
  await f.cleaner.release(mainToken); f.advance(1); await f.cleaner.collect(); assert.ok(f.exists(main));
});

testPosix("one-shot recovery starts at final release and off mode preserves its files", async t => {
  const f = fixture(t), id = f.session();
  f.cleaner.configure("off");
  const token = await f.cleaner.acquire(id, true, 987654);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  await store.save({ piSessionId: "side", acpSessionId: id, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() });
  await f.cleaner.release(token); f.advance(10);
  await f.cleaner.releaseSession("side"); await f.cleaner.collect(); assert.ok(f.exists(id));
  f.cleaner.configure("balanced");
  f.advance(0.99); assert.equal(await f.cleaner.collect(), 0);
  f.advance(0.01); assert.equal(await f.create().collect(), 1);
});

testPosix("final release preserves unregistered and ambiguously shared ACP mappings", async t => {
  const f = fixture(t), unknown = f.session(), shared = f.session();
  const token = await f.cleaner.acquire(shared, true, 987654); await f.cleaner.release(token);
  const file = path.join(f.root, "state/sessions.json"), store = new AcpSessionStore(file);
  const mapping = (piSessionId: string, acpSessionId: string) => ({ piSessionId, acpSessionId, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() });
  fs.writeFileSync(file, JSON.stringify([mapping("side", unknown), mapping("side", shared), mapping("other", shared)]));
  await f.cleaner.releaseSession("side"); await f.cleaner.collect();
  assert.equal((await store.list()).length, 3);
  assert.ok(f.exists(shared)); assert.ok(f.exists(unknown));
});

testPosix("final release cannot erase a newer mapping installed after its ownership snapshot", async t => {
  const f = fixture(t), old = f.session(), newer = f.session();
  f.cleaner.configure("balanced");
  const token = await f.cleaner.acquire(old, true, 987654); await f.cleaner.release(token);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  const mapping = { piSessionId: "side", acpSessionId: old, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() };
  await store.save(mapping);
  const inner = f.cleaner["sessionStore"], read = inner.listMappings.bind(inner); let calls = 0;
  inner.listMappings = async () => {
    if (++calls === 2) await store.save({ ...mapping, acpSessionId: newer });
    return read();
  };
  await f.cleaner.releaseSession("side"); await f.cleaner.collect();
  assert.equal((await store.get("side"))?.acpSessionId, newer);
  assert.ok(f.exists(newer)); assert.ok(f.exists(old));
});

testPosix("a persisted final-release marker repairs interrupted unmapping after process restart", async t => {
  const f = fixture(t), id = f.session();
  f.cleaner.configure("balanced");
  const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  await store.save({ piSessionId: "side", acpSessionId: id, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() });
  f.cleaner["sessionStore"].removeMappings = async () => { throw new Error("synthetic crash before unmapping"); };
  await assert.rejects(f.cleaner.releaseSession("side"), /synthetic crash/);
  assert.equal((await store.get("side"))?.acpSessionId, id);
  const restarted = f.create();
  await assert.rejects(restarted.acquire(id, false, 987654), /finally released/);
  assert.equal(await restarted.collect(), 0, "Recovery copy is retained across the interrupted cleanup");
  assert.equal(await store.get("side"), undefined); assert.ok(f.exists(id));
  f.advance(1); assert.equal(await restarted.collect(), 1);
});

testPosix("contended final release retries its intent and preserves the balanced recovery window", async t => {
  const f = fixture(t), id = f.session();
  f.cleaner.configure("balanced");
  const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  await store.save({ piSessionId: "side", acpSessionId: id, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() });
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  fs.mkdirSync(file + ".lock");
  await assert.rejects(f.cleaner.releaseSession("side"));
  assert.equal(f.cleaner.status().pendingLifecycleUpdates, 1);
  fs.rmdirSync(file + ".lock");
  const inner = f.cleaner["sessionStore"];
  const remove = inner.removeMappings.bind(inner);
  let durableAtUnmap = false;
  inner.removeMappings = async mappings => {
    const registry = JSON.parse(fs.readFileSync(file, "utf8"));
    const record = registry.sessions.find((v: { id: string }) => v.id === id);
    durableAtUnmap = !!record.disposableFor && Number.isFinite(record.disposableAt);
    return remove(mappings);
  };
  await f.cleaner.collect();
  assert.equal(durableAtUnmap, true, "a crash after unmapping must still leave final release evidence");
  assert.equal(await store.get("side"), undefined); assert.ok(f.exists(id));
  assert.equal(f.cleaner.status().pendingLifecycleUpdates, 0);
});

testPosix("duplicate OMP identities cannot authorize final-release deletion of either owned session", async t => {
  const f = fixture(t), ids = [f.session(), f.session()];
  for (const id of ids) { const token = await f.cleaner.acquire(id, true, 987654); await f.cleaner.release(token); }
  const file = path.join(f.root, "state/sessions.json");
  fs.writeFileSync(file, JSON.stringify(ids.map(acpSessionId => ({ piSessionId: "side", acpSessionId, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now() }))));
  await f.cleaner.releaseSession("side");
  f.cleaner.configure("balanced"); f.advance(100); await f.cleaner.collect();
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).length, 2);
  for (const id of ids) assert.ok(f.exists(id));
});

testPosix("duplicate cleanup ownership cannot hide another record's active lease", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state"), file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  registry.sessions.unshift({ ...registry.sessions[0], id: id.toUpperCase(), leases: [], replaced: true });
  fs.writeFileSync(file, JSON.stringify(registry));
  f.cleaner.configure("balanced"); f.advance(100);
  assert.equal(await f.cleaner.collect(), 0); assert.ok(f.exists(id));
  assert.ok(f.cleaner.status().failures > 0);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sessions[1].leases[0].token, token);
});

testPosix("recovery-path acquisition waits out short contention without blocking fail-fast callers", async t => {
  const f = fixture(t), id = f.session();
  await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  let openSleep: () => void = () => {};
  const sleepGate = new Promise<void>(resolve => { openSleep = resolve; });
  let sleeps = 0;
  (f.cleaner as any).acquireRetry = { now: Date.now, sleep: () => { sleeps++; return sleepGate; } };
  fs.mkdirSync(file + ".lock");
  const other = randomUUID();
  const attempt = f.cleaner.acquire(other, false, 987654, 5000);
  await new Promise(resolve => setTimeout(resolve, 20));
  f.advance(1);
  await assert.rejects(f.cleaner.touch(id), (error: NodeJS.ErrnoException) => error.code === "ELOCKED",
    "touch keeps its raw fail-fast identity instead of queueing behind the retrying acquire");
  fs.rmdirSync(file + ".lock");
  openSleep();
  const token = await attempt;
  assert.ok(token, "the lease is acquired once contention clears");
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(registry.sessions.find((v: any) => v.id === other).leases.length, 1);
  assert.ok(sleeps >= 1);
});

testPosix("a lock budget expiring under sustained contention wraps the raw ELOCKED cause", async t => {
  const f = fixture(t), id = f.session();
  await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  let lockClock = 1_000_000;
  let sleeps = 0;
  (f.cleaner as any).acquireRetry = { now: () => lockClock, sleep: async () => { sleeps++; lockClock += 10; } };
  fs.mkdirSync(file + ".lock");
  const failure = await f.cleaner.acquire(randomUUID(), false, 987654, 5000).then(() => undefined, error => error);
  assert.ok(failure instanceof Error);
  assert.equal(failure.message, "Timed out acquiring the ACP cleanup lease");
  assert.equal((failure.cause as NodeJS.ErrnoException)?.code, "ELOCKED");
  assert.ok(sleeps <= 501, `bounded sleep count: ${sleeps}`);
  fs.rmdirSync(file + ".lock");
});

testPosix("a non-lock registry failure bypasses the retry budget entirely", async t => {
  const f = fixture(t), id = f.session();
  await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  registry.sessions.unshift({ ...registry.sessions[0], id: id.toUpperCase(), leases: [] });
  fs.writeFileSync(file, JSON.stringify(registry));
  let sleeps = 0;
  (f.cleaner as any).acquireRetry = { now: Date.now, sleep: async () => { sleeps++; } };
  await assert.rejects(f.cleaner.acquire(randomUUID(), false, 987654, 5000), /Duplicate ACP cleanup ownership/);
  assert.equal(sleeps, 0);
});

testPosix("the default acquisition path keeps the raw ELOCKED identity", async t => {
  const f = fixture(t), id = f.session();
  await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  let sleeps = 0;
  (f.cleaner as any).acquireRetry = { now: Date.now, sleep: async () => { sleeps++; } };
  fs.mkdirSync(file + ".lock");
  await assert.rejects(f.cleaner.acquire(randomUUID(), false, 987654), (error: NodeJS.ErrnoException) => error.code === "ELOCKED");
  assert.equal(sleeps, 0);
  fs.rmdirSync(file + ".lock");
});

testPosix("the lock budget and the retention policy advance on separate clocks", async t => {
  const f = fixture(t), id = f.session();
  await f.cleaner.acquire(id, true, 987654);
  const state = path.join(f.root, "state");
  const file = path.join(state, fs.readdirSync(state).find(n => n.startsWith("cleanup-sessions-"))!);
  let lockClock = 5_000_000_000;
  let openSleep: () => void = () => {};
  const sleepGate = new Promise<void>(resolve => { openSleep = resolve; });
  (f.cleaner as any).acquireRetry = { now: () => lockClock, sleep: () => sleepGate };
  fs.mkdirSync(file + ".lock");
  const other = randomUUID();
  let settled = false;
  const attempt = f.cleaner.acquire(other, false, 987654, 5000);
  void attempt.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  f.advance(7);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "policy time must not spend the lock budget");
  lockClock += 6000;
  openSleep();
  await assert.rejects(attempt, /Timed out acquiring the ACP cleanup lease/);
  fs.rmdirSync(file + ".lock");
  const second = randomUUID();
  assert.ok(await f.cleaner.acquire(second, false, 987654, 5000));
  const registry = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(registry.sessions.find((v: any) => v.id === second).lastUsed, 1_000_000 + 7 * 86_400_000,
    "lastUsed comes from the policy clock even while the lock clock runs far ahead");
});

testPosix("trackSource stamps only mapped owned records", async t => {
  const f = fixture(t);
  const matching = f.session(), unrelated = f.session(), foreign = f.session();
  await f.cleaner.acquire(matching, true, 987654);
  await f.cleaner.acquire(unrelated, true, 987654);
  await f.cleaner.acquire(foreign, false, 987654);
  const root = path.join(f.root, "sessions"), file = path.join(root, "workspace", "chat.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "omp-chat" }) + "\n");
  const mappingFile = path.join(f.root, "state", "sessions.json");
  const mapping = (piSessionId: string, acpSessionId: string) => ({ piSessionId, acpSessionId, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "test", lastActive: Date.now() });
  fs.writeFileSync(mappingFile, JSON.stringify([
    mapping("omp-chat", matching),
    mapping("other-pi", unrelated),
    mapping("unowned", foreign),
  ]));
  await f.cleaner.trackSource("omp-chat", file);
  const unowned = path.join(root, "workspace", "unowned.jsonl");
  fs.writeFileSync(unowned, JSON.stringify({ type: "session", id: "unowned" }) + "\n");
  await f.cleaner.trackSource("unowned", unowned);
  const registryPath = path.join(f.root, "state", fs.readdirSync(path.join(f.root, "state")).find(n => n.startsWith("cleanup-sessions-"))!);
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const stat = fs.statSync(root);
  assert.deepEqual(registry.sessions.find((v: any) => v.id === matching).ompSource,
    { id: "omp-chat", file: path.resolve(file), root, device: stat.dev, inode: stat.ino });
  assert.equal(registry.sessions.find((v: any) => v.id === unrelated).ompSource, undefined, "a mapping for another OMP session never stamps");
  assert.equal(registry.sessions.find((v: any) => v.id === foreign).ompSource, undefined, "an unowned record is never stamped");
});

testPosix("an unreadable journal marks the scan incomplete instead of failing it", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-source-scan-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "workspace"));
  fs.writeFileSync(path.join(root, "workspace", "good.jsonl"), JSON.stringify({ type: "session", id: "good" }) + "\n");
  assert.deepEqual([...(await findSources(root)).sources.keys()], ["good"]);
  assert.equal((await findSources(root)).complete, true);
  fs.writeFileSync(path.join(root, "workspace", "empty.jsonl"), "");
  const scan = await findSources(root);
  assert.deepEqual([...scan.sources.keys()], ["good"], "readable headers are still indexed");
  assert.equal(scan.complete, false);
  fs.writeFileSync(path.join(root, "workspace", "empty.jsonl"), '{"type":"session","id":"half');
  assert.equal((await findSources(root)).complete, false, "a truncated header is equally unprovable");
});

testPosix("duplicate journal IDs stay ambiguous instead of naming a move target", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-source-duplicate-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "workspace"));
  const header = JSON.stringify({ type: "session", id: "duplicate" }) + "\n";
  fs.writeFileSync(path.join(root, "workspace", "one.jsonl"), header);
  fs.writeFileSync(path.join(root, "workspace", "backup.jsonl"), header);
  fs.writeFileSync(path.join(root, "workspace", "third.jsonl"), header);
  const scan = await findSources(root);
  assert.equal(scan.sources.has("duplicate"), false);
  assert.equal(scan.complete, false);
});

testPosix("a symlinked journal is rejected without canonical path comparison", async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "omp-source-symlink-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const real = path.join(root, "real.jsonl");
  const link = path.join(root, "link.jsonl");
  fs.writeFileSync(real, JSON.stringify({ type: "session", id: "symlink-source" }) + "\n");
  fs.symlinkSync(real, link);
  assert.equal(await sourceId(real), "symlink-source");
  await assert.rejects(sourceId(link), /Symlinked OMP session/);
});

testPosix("trackSource rejects an intermediate symlinked bucket", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.release(token);
  const root = path.join(f.root, "sessions");
  const external = path.join(f.root, "external");
  fs.mkdirSync(external, { recursive: true });
  const file = path.join(external, "chat.jsonl");
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "omp-chat" }) + "\n");
  fs.mkdirSync(root, { recursive: true });
  fs.symlinkSync(external, path.join(root, "workspace"), "dir");
  fs.writeFileSync(path.join(f.root, "state", "sessions.json"), JSON.stringify([{
    piSessionId: "omp-chat", acpSessionId: id, acpModelId: "flash", cwd: f.root,
    messageCount: 1, historyFingerprint: "test", lastActive: Date.now(),
  }]));
  await assert.rejects(
    f.cleaner.trackSource("omp-chat", path.join(root, "workspace", "chat.jsonl")),
    /Symlink/u,
  );
  const state = path.join(f.root, "state");
  const registry = JSON.parse(fs.readFileSync(path.join(state, fs.readdirSync(state).find(name => name.startsWith("cleanup-sessions-"))!), "utf8"));
  assert.equal(registry.sessions.find((record: any) => record.id === id)?.ompSource, undefined);
});

testPosix("a corrupt sibling journal cannot prove a missing source was deleted", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  const source = await trackedSource(f, id);
  await f.cleaner.release(token);
  const corrupt = path.join(source.root, "workspace", "empty.jsonl");
  fs.writeFileSync(corrupt, "");
  fs.unlinkSync(source.file);
  f.advance(1); assert.equal(await f.cleaner.collect(), 0);
  f.advance(1); assert.equal(await f.cleaner.collect(), 0, "an unreadable header leaves absence unproven");
  assert.ok(f.exists(id)); assert.equal(f.cleaner.status().failures, 0, "one bad journal is not a scan failure");
  fs.unlinkSync(corrupt);
  await f.cleaner.collect();
  f.advance(1); assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(id), false);
});

testPosix("retired unmapped orphans whose confirmation chain broke are reclaimed after grace/idle period", async t => {
  const f = fixture(t), brokenConservative = f.session(), brokenBalanced = f.session();
  const t1 = await f.cleaner.acquire(brokenConservative, true, 987654);
  await f.cleaner.retire("sid:abandoned", brokenConservative);
  await f.cleaner.release(t1);
  f.advance(6.9);
  assert.equal(await f.cleaner.collect(), 0, "conservative waits full idleDays before reclaiming unconfirmed retired session");
  f.advance(0.2);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(brokenConservative), false);

  f.cleaner.configure("balanced");
  const t2 = await f.cleaner.acquire(brokenBalanced, true, 987654);
  await f.cleaner.retire("sid:abandoned-2", brokenBalanced);
  await f.cleaner.release(t2);
  f.advance(0.9);
  assert.equal(await f.cleaner.collect(), 0, "balanced waits orphanGraceDays before reclaiming unconfirmed retired session");
  f.advance(0.2);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(brokenBalanced), false);
});

testPosix("sessionStore overwrite, expiry, cap eviction and clear notify cleanup to prevent orphan leaks", async t => {
  const f = fixture(t);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  const oldId = f.session(), newId = f.session(), clearedId = f.session();
  for (const id of [oldId, newId, clearedId]) {
    const token = await f.cleaner.acquire(id, true, 987654);
    await f.cleaner.release(token);
  }
  await store.save({ piSessionId: "chat", acpSessionId: oldId, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "h1", lastActive: Date.now() });
  await store.save({ piSessionId: "chat", acpSessionId: newId, acpModelId: "flash", cwd: f.root, messageCount: 2, historyFingerprint: "h2", lastActive: Date.now() });
  await f.cleaner.confirm("sid:chat", newId);
  assert.equal(f.exists(oldId), false, "overwritten acpSessionId is retired and cleaned up upon replacement confirmation");
  assert.ok(f.exists(newId));

  await store.save({ piSessionId: "other", acpSessionId: clearedId, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "h1", lastActive: Date.now() });
  await store.clear();
  // Restarting SessionCleanup before collect() must still see the durable discard notes
  assert.equal(await f.create().collect(), 2, "clear() durably marks all previously mapped owned sessions disposable");
  assert.equal(f.exists(newId), false);
  assert.equal(f.exists(clearedId), false);
});

testPosix("sessionStore save flushes replacement and cap-eviction cleanup notes", async t => {
  const f = fixture(t);
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  let flushes = 0;
  const originalFlush = f.cleaner.flushStoreNotes.bind(f.cleaner);
  f.cleaner.flushStoreNotes = async () => { flushes++; await originalFlush(); };
  const record = (piSessionId: string, acpSessionId: string, lastActive = Date.now()) => ({
    piSessionId, acpSessionId, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "h", lastActive,
  });
  await store.save(record("chat", randomUUID()));
  await store.save(record("chat", randomUUID()));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(flushes > 0, "replacement notes must reach the cleanup ledger");
  const afterReplacement = flushes;
  for (let i = 0; i < 256; i++) await store.save(record(`cap-${i}`, randomUUID(), i));
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.ok(flushes > afterReplacement, "cap eviction notes must reach the cleanup ledger");
  assert.equal((await store.list()).length, 256);
});

testPosix("trackSource after /fresh rotation associates the rotated routing ID with the journal file and cleans up on file deletion", async t => {
  const f = fixture(t), preFresh = f.session(), postFresh = f.session();
  for (const id of [preFresh, postFresh]) {
    const token = await f.cleaner.acquire(id, true, 987654);
    await f.cleaner.release(token);
  }
  const root = path.join(f.root, "sessions"), file = path.join(root, "workspace", "chat.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "header-id" }) + "\n");
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  await store.save({ piSessionId: "header-id", acpSessionId: preFresh, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "h1", lastActive: Date.now() });
  await f.cleaner.trackSource("header-id", file);

  // Real OMP /fresh keeps the old mapping in sessions.json while adding the rotated provider sessionId on the same file
  await store.save({ piSessionId: "rotated-id", acpSessionId: postFresh, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "h2", lastActive: Date.now() });
  await f.cleaner.trackSource("rotated-id", file);
  assert.equal(await store.get("header-id"), undefined, "superseded pre-/fresh mapping is removed from sessions.json");
  assert.equal(await f.cleaner.collect(), 1, "pre-/fresh session for the same file is marked disposable and reclaimed");
  assert.equal(f.exists(preFresh), false);
  assert.ok(f.exists(postFresh));

  // Deleting the OMP .jsonl file also cleans up the post-/fresh session and its rotated mapping
  fs.unlinkSync(file);
  await f.cleaner.collect();
  f.advance(61 / 86400);
  assert.equal(await f.cleaner.collect(), 1);
  assert.equal(f.exists(postFresh), false);
  assert.equal(await store.get("rotated-id"), undefined);
});

testPosix("filenames starting with double dots inside sessions are accepted", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.release(token);
  const root = path.join(f.root, "sessions"), file = path.join(root, "workspace", "..foo.jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "dotdot-id" }) + "\n");
  const store = new AcpSessionStore(path.join(f.root, "state/sessions.json"));
  await store.save({ piSessionId: "dotdot-id", acpSessionId: id, acpModelId: "flash", cwd: f.root, messageCount: 1, historyFingerprint: "h", lastActive: Date.now() });
  await f.cleaner.trackSource("dotdot-id", file);
  assert.equal(await sourceId(file), "dotdot-id");
});

testPosix("continuous touch calls every 30s flush lastUsed after 60s", async t => {
  const f = fixture(t), id = f.session();
  const token = await f.cleaner.acquire(id, true, 987654);
  await f.cleaner.release(token);
  const state = path.join(f.root, "state");
  const registryFile = path.join(state, fs.readdirSync(state).find(name => name.startsWith("cleanup-sessions-"))!);
  const readLastUsed = () => JSON.parse(fs.readFileSync(registryFile, "utf8")).sessions.find((s: { id: string }) => s.id === id).lastUsed as number;
  const initial = readLastUsed();
  f.advance(30 / 86400);
  await f.cleaner.touch(id);
  assert.equal(readLastUsed(), initial);
  f.advance(30 / 86400);
  await f.cleaner.touch(id);
  assert.equal(readLastUsed(), initial + 60_000);
});
