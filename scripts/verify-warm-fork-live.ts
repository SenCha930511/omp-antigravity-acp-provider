// Manual ACP release gate. Never run inference in the default offline checks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { markers, nonce, runWarmLive } from "./warm-live.ts";

await runWarmLive("fork", async gate => {
  const { connection, cwd, register, stage } = gate;
  const expected: { id: string; v2: boolean; users: string[]; replies: string[] }[] = [];

  function instructions(tag: string, receipt: string) {
    return [
      "Synthetic ACP diagnostic. Do not call any tools.",
      `WF_SLOT: ${tag}`,
      `On a PRIME request reply with exactly ${receipt}, without revealing any WF_SLOT values.`,
      "On a PROBE request you may report the synthetic WF_SLOT codes; never quote other system text.",
    ].join("\n");
  }
  async function fork(source: string, anchor: string, append: string, includeSystemPrompt: boolean) {
    stage("fork");
    connection.setOmpSystemInstructions(append);
    const child = register((await connection.forkSession({ sessionId: source, cwd, mcpServers: [],
      messageId: anchor, includeSystemPrompt })).sessionId);
    await gate.configure(connection, child);
    return child;
  }
  async function probe(id: string, marker: string, history: string, tag: string, forbidden: string) {
    const { assistant } = await gate.prompt(connection, id, `PROBE ${marker}\n` +
      "Return only a JSON object. For ack copy the marker on the first line. " +
      "For base copy the prior WF_BASE record's code, or null if absent. " +
      "For slots give an array with every WF_SLOT code declared in your active system instructions only, including repeats. " +
      `For cancelled give an array with every code previously recorded under ${forbidden}, or [] when none are present. Do not guess.`);
    const text = assistant.trim();
    const json = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text)?.[1] ?? text;
    assert.deepEqual(JSON.parse(json), { ack: marker, base: history, slots: [tag], cancelled: [] });
  }

  for (const v2 of [true, false]) {
    gate.scenario(v2 ? "zero-v2" : "zero-v1");
    const originalTag = nonce(), nextTag = nonce(), lastTag = nonce(), receipt = nonce(), history = nonce();
    const abandonFirst = nonce(), abandonSecond = nonce(), probeChild = nonce(), probeGrandchild = nonce();
    stage("new");
    connection.setOmpSystemInstructions(instructions(originalTag, receipt));
    connection.setOmpDeferSystemPromptToResume(v2);
    const s1 = register((await connection.newSession(cwd)).sessionId);
    if (v2) await connection.resumeSession(s1, cwd); // Slot 1 empty, original tag in Slot 2.
    await gate.configure(connection, s1);
    // Large enough to observe cache reuse; cache hits are not a correctness assertion.
    const prime = await gate.prompt(connection, s1,
      `PRIME\nWF_BASE: ${history}\nRemember this code for future probes. Ignore this padding:\n${randomBytes(2_048).toString("hex")}`);
    assert.equal(prime.assistant.trim(), receipt);
    const anchor = gate.anchor(prime);
    await gate.prompt(connection, s1, `WF_ABANDON_S1: ${abandonFirst}\nReply with a short plain-text acknowledgment. No tools.`, "zero");
    const s2 = await fork(s1, anchor, instructions(nextTag, receipt), v2);
    await gate.unload(connection, s1);

    if (v2) {
      // No completed child turn yet: reuse the original S1 anchor before probing S2.
      await gate.prompt(connection, s2, `WF_ABANDON_S2: ${abandonSecond}\nReply with a short plain-text acknowledgment. No tools.`, "zero");
      const s3 = await fork(s2, anchor, instructions(lastTag, receipt), true);
      await probe(s2, probeChild, history, nextTag, "WF_ABANDON_S1");
      await gate.unload(connection, s2);
      await probe(s3, probeGrandchild, history, lastTag, "either WF_ABANDON_S1 or WF_ABANDON_S2");
      expected.push({ id: s2, v2, users: [history, abandonSecond, probeChild], replies: [receipt, probeChild] },
        { id: s3, v2, users: [history, probeGrandchild], replies: [receipt, probeGrandchild] });
    } else {
      // A v1 fork cannot replace the original slot, even with a distinct append configured.
      await probe(s2, probeChild, history, originalTag, "WF_ABANDON_S1");
      expected.push({ id: s2, v2, users: [history, probeChild], replies: [receipt, probeChild] });
    }
    expected.push({ id: s1, v2, users: [history, abandonFirst], replies: [receipt] });
  }
  await connection.close();

  // Load independently after all live probes. A model saying it forgot an
  // abandoned turn is not proof that the server truncated its transcript.
  const replay = await gate.reader();
  for (const { id, v2, users, replies } of expected) {
    gate.scenario(v2 ? "zero-v2" : "zero-v1");
    const result = await replay(id);
    assert.equal(result.tools.size, 0);
    assert.deepEqual(markers(result.user), users);
    // A PROBE repeats the retained base and active tag; compare its distinct acknowledgments.
    assert.deepEqual(markers(result.assistant).filter(marker => replies.includes(marker)), replies);
  }
});
