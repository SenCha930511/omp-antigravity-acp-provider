import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { AcpSessionStore, invalidateBranch, nextDirectory, registerSessionStoreCleanup,
  registerSessionStoreMutationObserver, SESSION_STORE_TTL_MS, type SavedSessionRecord } from "../extension/session-store.ts";
import { assistantRewriteProof } from "../extension/runtime/history-boundary.ts";
import { captureImageHistoryCheckpoint } from "../extension/runtime/image-history.ts";
import { capturePrunedHistoryCheckpoint } from "../extension/runtime/pruned-history.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const checkpoint = (acpSessionId: string, lastActive = Date.now()): SavedSessionRecord => ({
  piSessionId: "chat", cwd: "/example", acpModelId: "model", acpSessionId, lastActive,
  messageCount: 3, historyFingerprint: hash(acpSessionId), ompCheckpointVersion: 2, ompInFlight: false,
});
const anchor = (n: number) => ({ messageId: `step-${n}`, messageCount: n, boundaryId: randomUUID(),
  acpModelId: "model", historyFingerprint: hash(n), conversationFingerprint: hash("conversation"),
  expectedAssistantFingerprint: hash("answer"), expectedAssistantNormalized: hash("normalized") });
const pending = [{ callId: "tool-id", toolName: "read", resultFingerprint: hash("sensitive result") }];
async function fixture(t: TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-branches-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return new AcpSessionStore(path.join(dir, "sessions.json"));
}
async function publish(store: AcpSessionStore, row: SavedSessionRecord) {
  const previous = await store.readDirectory(row.piSessionId);
  const next = nextDirectory(previous, row);
  assert.equal(await store.commitDirectory(row.piSessionId, previous?.ompDirectory?.revision, next), "committed");
  return next;
}

test("switching A → B → A restores history without retiring a member, invalidation affects only its owner", async t => {
  const store = await fixture(t);
  const retired: string[] = [], removed: string[] = [];
  registerSessionStoreCleanup(store.stateDir, { noteStoreDiscarded: id => retired.push(id), noteStoreRetired: (_, id) => retired.push(id) });
  t.after(registerSessionStoreMutationObserver(store.stateDir, { onRemoved: id => removed.push(id), onCleared() {} }));
  const a = nextDirectory(undefined, checkpoint("A"), { anchors: [anchor(2)] });
  await store.commitDirectory("chat", undefined, a);
  const b = nextDirectory(a, checkpoint("B"), { anchors: [anchor(3)] });
  await store.commitDirectory("chat", a.ompDirectory.revision, b);
  const back = await publish(new AcpSessionStore(store.file), checkpoint("A"));
  assert.deepEqual(back.ompDirectory.active.anchors, a.ompDirectory.active.anchors);
  assert.deepEqual(retired, []);
  assert.deepEqual(removed.splice(0), ["chat", "chat"]);
  const invalidated = invalidateBranch(back, "B")!;
  assert.equal(await store.commitDirectory("chat", back.ompDirectory.revision, invalidated), "committed");
  const current = (await store.readDirectory("chat"))!.ompDirectory!;
  assert.deepEqual(current.active, back.ompDirectory.active);
  assert.equal(current.parked[0].history.generation, b.ompDirectory.active.generation + 1);
  assert.deepEqual(current.parked[0].history.anchors, []);
  assert.equal(await store.commitDirectory("chat", back.ompDirectory.revision, nextDirectory(back, checkpoint("B"))), "conflict");
  const staleHistory = nextDirectory(invalidated, checkpoint("B"), b.ompDirectory.active);
  assert.equal(await store.commitDirectory("chat", current.revision, staleHistory), "conflict");
  assert.deepEqual(removed, []);
  assert.deepEqual((await store.listMappings()).map(m => [m.acpSessionId, m.active]), [["A", true], ["B", false]]);
  assert.equal(await store.removeIfMatches("chat", "A"), true);
  assert.equal(await store.get("chat"), undefined);
  const quarantined = await store.readDirectory("chat");
  assert.equal(quarantined?.ompDirectory?.active.unavailable, true);
  assert.equal(quarantined?.ompDirectory?.parked[0].acpSessionId, "B");
  await publish(store, checkpoint("B"));
  assert.deepEqual(retired, ["A"]);
});

test("mutable queued proof inputs are snapshotted, common prefixes stored once and later edits preserve earlier proof versions", async t => {
  const store = await fixture(t);
  const messages = [
    { role: "user", content: [{ type: "text", text: "private prompt" }, { type: "image", data: "private image bytes" }] },
    { role: "toolResult", toolCallId: "tool-id", toolName: "read", isError: false, content: "sensitive result" },
    { role: "user", content: "private prompt" },
  ];
  const earlier = { ...anchor(2), pruned: capturePrunedHistoryCheckpoint(messages.slice(0, 2), hash),
    images: captureImageHistoryCheckpoint(messages.slice(0, 2), hash) };
  const oldToolDigest = earlier.pruned!.records[1].digest;
  messages[1].content = "pruned";
  const later = { ...anchor(3), pruned: capturePrunedHistoryCheckpoint(messages, hash), images: captureImageHistoryCheckpoint(messages, hash) };
  const next = nextDirectory(undefined, checkpoint("A"), { anchors: [earlier, later], pruned: later.pruned, images: later.images });
  const saved = store.commitDirectory("chat", undefined, next);
  Object.assign(earlier.pruned!.records[1], { digest: hash("mutation") });
  assert.equal(await saved, "committed");
  const raw = await fs.readFile(store.file, "utf8");
  assert.doesNotMatch(raw, /private image bytes|sensitive result|private prompt/);
  assert.equal(raw.split(earlier.pruned!.records[0].digest).length - 1, 2, "one copy per independent proof kind");
  const history = (await new AcpSessionStore(store.file).readDirectory("chat"))!.ompDirectory!.active;
  assert.equal(history.anchors[0].pruned!.records[1].digest, oldToolDigest);
  assert.equal(history.anchors[0].pruned!.hasToolResults, true);
  assert.deepEqual(history.anchors[1], later);
  assert.deepEqual(history.images, later.images);
  await fs.writeFile(store.file, raw.replace(oldToolDigest, hash("corrupted slot")));
  const recovered = (await store.readDirectory("chat"))!.ompDirectory!.active;
  assert.equal(recovered.anchors[0].pruned, undefined);
  assert.deepEqual(recovered.anchors[0].images, earlier.images);
  assert.deepEqual(recovered.anchors[1], later);
});

test("assistant rewrite proofs survive the session store and malformed proofs are rejected on read", async t => {
  const store = await fixture(t);
  const messages = [
    { role: "user", content: "question" },
    { role: "assistant", provider: "acp", model: "model", content: [
      { type: "thinking", thinking: "private thought" },
      { type: "text", text: "visible answer" },
      { type: "toolCall", id: "call", name: "read", arguments: { path: "a" }, thoughtSignature: "sig" },
    ] },
    { role: "user", content: "next" },
  ];
  const pruned = capturePrunedHistoryCheckpoint(messages, hash, { assistantProof: assistantRewriteProof });
  assert.ok(pruned);
  assert.equal(pruned.hasAssistantRewrites, true);
  assert.equal(pruned.hasToolResults, false);
  const earlierPruned = capturePrunedHistoryCheckpoint(messages.slice(0, 2), hash, { assistantProof: assistantRewriteProof });
  assert.ok(earlierPruned);
  const earlier = { ...anchor(2), pruned: earlierPruned };
  const next = nextDirectory(undefined, checkpoint("A"), { anchors: [earlier], pruned });
  assert.equal(await store.commitDirectory("chat", undefined, next), "committed");
  const raw = await fs.readFile(store.file, "utf8");
  assert.doesNotMatch(raw, /private thought|visible answer/);
  const history = (await new AcpSessionStore(store.file).readDirectory("chat"))!.ompDirectory!.active;
  assert.equal(history.pruned?.hasAssistantRewrites, true);
  assert.equal(history.pruned?.hasToolResults, false);
  assert.deepEqual(history.pruned?.records, pruned.records);
  assert.equal(history.anchors[0].pruned?.hasAssistantRewrites, true);
  assert.deepEqual(history.anchors[0].pruned?.records, earlierPruned.records);

  type StoredCall = { digest: string; shell: string; extra?: unknown };
  type StoredThinking = { position: number; digest: string; extra?: unknown };
  type StoredAssistant = { shape: string; calls: StoredCall[]; thinking: StoredThinking[]; extra?: unknown };
  const rows = JSON.parse(raw);
  const corruptions: ((assistant: StoredAssistant) => void)[] = [
    assistant => { assistant.shape = "short"; },
    assistant => { assistant.extra = true; },
    assistant => { assistant.calls[0]!.shell = "not-a-digest"; },
    assistant => { assistant.calls[0]!.extra = true; },
    assistant => { assistant.calls = Array.from({ length: 257 }, () => ({ digest: hash("d"), shell: hash("s") })); },
    assistant => { assistant.thinking[0]!.digest = "short"; },
    assistant => { assistant.thinking[0]!.position = -1; },
    assistant => { assistant.thinking[0]!.extra = true; },
    assistant => { assistant.thinking = Array.from({ length: 65 }, () => ({ position: 0, digest: hash("t") })); },
    assistant => { Reflect.deleteProperty(assistant, "thinking"); },
  ];
  for (const corrupt of corruptions) {
    const corrupted = structuredClone(rows);
    const slot = corrupted[0].ompDirectory.active.proofs.pruned.flat()
      .find((entry: { record: { role: string } }) => entry.record.role === "assistant");
    assert.ok(slot);
    corrupt(slot.record.assistant);
    await fs.writeFile(store.file, JSON.stringify(corrupted));
    const recovered = (await new AcpSessionStore(store.file).readDirectory("chat"))!.ompDirectory!.active;
    assert.equal(recovered.pruned, undefined);
    assert.equal(recovered.anchors[0].pruned, undefined);
  }
});

test("retention keeps the latest anchors and protects live and undelivered branches without overfilling the directory", async t => {
  const store = await fixture(t);
  const now = Date.now();
  const a = nextDirectory(undefined, { ...checkpoint("A", now - 6000), messageCount: 34, ompPendingDeliveries: pending },
    { anchors: Array.from({ length: 34 }, (_, i) => anchor(i + 1)) });
  await store.commitDirectory("chat", undefined, a);
  const leased = new Set(["B"]), removed: string[] = [];
  registerSessionStoreCleanup(store.stateDir, { withProtectedSessions: action => action(leased),
    noteStoreRetired: (_, id) => removed.push(id), noteStoreDiscarded: id => removed.push(id) });
  for (const [i, id] of ["B", "C", "D", "E", "F"].entries()) await publish(store, checkpoint(id, now - (5 - i) * 1000));
  assert.deepEqual(removed, ["C"]);
  const full = (await store.readDirectory("chat"))!;
  const prior = full.ompDirectory!.parked.find(b => b.acpSessionId === "A")!;
  assert.deepEqual(prior.ompPendingDeliveries, pending);
  assert.equal(prior.history.anchors.length, 32);
  assert.equal(prior.history.anchors[0].messageId, "step-3");
  for (const id of ["D", "E", "F"]) leased.add(id);
  assert.equal(await store.commitDirectory("chat", full.ompDirectory!.revision, nextDirectory(full, checkpoint("G"))), "not-retained");
  assert.deepEqual(await store.readDirectory("chat"), full);
  const newWorkspace = nextDirectory(full, { ...checkpoint("H"), cwd: "/different" });
  assert.equal(await store.commitDirectory("chat", full.ompDirectory!.revision, newWorkspace), "not-retained");
  assert.deepEqual((await store.readDirectory("chat"))!.ompDirectory, full.ompDirectory);
});

test("expiry uses independent lastUsed timestamps and never hides a healthy sibling or promotes it on read", async t => {
  const store = await fixture(t);
  const old = Date.now() - SESSION_STORE_TTL_MS - 100;
  const a = await publish(store, checkpoint("A"));
  const expired = nextDirectory(a, checkpoint("B", old));
  await store.commitDirectory("chat", a.ompDirectory.revision, expired);
  assert.equal(await store.get("chat"), undefined);
  const directory = (await store.readDirectory("chat"))!;
  assert.equal(directory.ompDirectory!.active.unavailable, true);
  assert.equal(directory.ompDirectory!.parked[0].history.lastUsed, a.lastActive);
  const c = await publish(store, checkpoint("C"));
  assert.deepEqual(c.ompDirectory.parked.map(b => b.acpSessionId), ["A"]);
});

test("an in-flight marker retains earlier anchors but does not let the head become a parked branch", async t => {
  const store = await fixture(t);
  const original = anchor(3);
  const first = nextDirectory(undefined, checkpoint("A"), { anchors: [original] });
  await store.commitDirectory("chat", undefined, first);
  const inFlight = nextDirectory(first, { ...checkpoint("A"), ompInFlight: true });
  await store.commitDirectory("chat", first.ompDirectory.revision, inFlight);
  const saved = await store.get("chat");
  assert.equal(saved?.ompInFlight, true);
  assert.deepEqual(saved?.ompDirectory?.active.anchors, [original]);
  const after = await publish(store, checkpoint("B"));
  assert.deepEqual(after.ompDirectory.parked, []);
});

test("old directories restore active and parked anchors independently of obsolete fork metadata", async t => {
  const store = await fixture(t);
  const afterCancel = { ...checkpoint("A"), ompCancelledCheckpoint: true, ompCancelledHadOutput: false };
  const sibling = { ...checkpoint("B"), ompForkUnconfirmed: true as const };
  const { piSessionId, cwd, ...parkedCheckpoint } = sibling;
  const active = { generation: 2, lastUsed: afterCancel.lastActive, anchors: [anchor(2)] };
  const parked = { generation: 3, lastUsed: sibling.lastActive, anchors: [anchor(3)] };
  const revision = randomUUID();
  const raw = JSON.stringify([{ ...afterCancel, ompDirectory: {
    version: 1, revision,
    active: { ...active, legacy: { kind: "cancelled-base", messageId: "step-12" } },
    parked: [{ ...parkedCheckpoint, history: { ...parked, legacy: { kind: "completed", messageId: "step-42" } } }],
  } }]);
  await fs.writeFile(store.file, raw);

  const restored = await store.readDirectory(piSessionId);
  assert.deepEqual(restored?.ompDirectory, { version: 1, revision, active, parked: [{ ...parkedCheckpoint, history: parked }] });
  assert.equal(await fs.readFile(store.file, "utf8"), raw);
  await publish(store, { ...parkedCheckpoint, piSessionId, cwd });
  const reopened = (await new AcpSessionStore(store.file).readDirectory(piSessionId))!;
  assert.equal(reopened.ompForkUnconfirmed, true);
  assert.deepEqual(reopened.ompDirectory!.active.anchors, parked.anchors);
  assert.deepEqual(reopened.ompDirectory!.parked[0].history.anchors, active.anchors);
  const [persisted] = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.equal(persisted.ompDirectory.active.legacy, undefined);
  assert.equal(persisted.ompDirectory.parked[0].history.legacy, undefined);

  assert.equal(await store.clearForkEvidenceIfMatches(piSessionId, "A"), true);
  const invalidated = (await store.readDirectory(piSessionId))!.ompDirectory!;
  assert.deepEqual(invalidated.active.anchors, parked.anchors);
  assert.deepEqual(invalidated.parked[0].history.anchors, []);
  assert.equal(invalidated.parked[0].history.generation, active.generation + 1);
});

test("a parked ACP identity cannot be claimed elsewhere, even after a restart", async t => {
  const store = await fixture(t);
  await publish(store, checkpoint("A"));
  await publish(store, checkpoint("B"));
  const other = new AcpSessionStore(store.file);
  await assert.rejects(other.save({ ...checkpoint("A"), piSessionId: "other" }), /another OMP session/);
  await assert.rejects(other.save(checkpoint("B")), /versioned/);
  const [original] = JSON.parse(await fs.readFile(store.file, "utf8"));
  await fs.writeFile(store.file, JSON.stringify([original, { ...checkpoint("A"), piSessionId: "other" }]));
  assert.equal(await store.readDirectory("chat"), undefined);
  assert.equal(await store.get("other"), undefined);
  assert.equal(await store.removeIfMatches("chat", "A"), false);
  await assert.rejects(store.clear(), /ambiguous/);
  assert.deepEqual((await store.listMappings()).filter(m => m.ambiguous).map(m => m.acpSessionId), ["B", "A", "A"]);
});

test("global capacity skips leased and pending routes before evicting an idle mapping", async t => {
  const store = await fixture(t);
  const now = Date.now();
  const rows = Array.from({ length: 256 }, (_, i) => ({
    ...checkpoint(`acp-${i}`, now - 1000 + i), piSessionId: `route-${i}`, ...(i === 1 && { ompPendingDeliveries: pending }),
  }));
  await fs.writeFile(store.file, JSON.stringify(rows));
  const release = await store.acquireSessionLease("route-0", () => {});
  try {
    await publish(store, checkpoint("new"));
    assert.equal((await store.get("route-0"))?.acpSessionId, "acp-0");
    assert.deepEqual((await store.get("route-1"))?.ompPendingDeliveries, pending);
    assert.equal(await store.get("route-2"), undefined);
    assert.equal((await store.listMappings()).length, 256);
  } finally { await release(); }
});

test("a write reporting failure after atomic rename is distinguishable by its proposed revision", async t => {
  const store = await fixture(t);
  const a = await publish(store, checkpoint("A"));
  const b = nextDirectory(a, checkpoint("B"));
  const rename = fs.rename;
  t.mock.method(fs, "rename", async (from: string, to: string) => {
    await rename(from, to);
    if (to === store.file) throw new Error("post-rename error");
  });
  await assert.rejects(store.commitDirectory("chat", a.ompDirectory.revision, b), /post-rename/);
  const observed = (await new AcpSessionStore(store.file).readDirectory("chat"))!;
  assert.equal(observed.ompDirectory!.revision, b.ompDirectory.revision);
  assert.equal(observed.acpSessionId, "B");
  assert.equal(observed.ompDirectory!.parked[0].acpSessionId, "A");
});

test("cleanup snapshots cannot remove newer branches, a leased route, or promote a parked sibling", async t => {
  const store = await fixture(t);
  await publish(store, checkpoint("A"));
  const stale = await store.listMappings();
  await publish(store, checkpoint("B"));
  await store.removeMappings(stale);
  const current = await store.listMappings();
  assert.deepEqual(current.map(m => m.acpSessionId), ["B", "A"]);
  await store.removeMappings(current.filter(m => m.active));
  assert.deepEqual(await store.listMappings(), current);
  const release = await store.acquireSessionLease("chat", () => {});
  try {
    await store.removeMappings(current);
    assert.deepEqual(await store.listMappings(), current);
  } finally { await release(); }
  await store.removeMappings(current.filter(m => !m.active));
  assert.equal((await store.readDirectory("chat"))!.acpSessionId, "B");
  assert.deepEqual((await store.listMappings()).map(m => m.acpSessionId), ["B"]);
});
