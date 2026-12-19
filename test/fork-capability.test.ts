import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  isCanonicalForkMessageId,
  sessionRoutingRequest,
  supportsTargetedSessionFork,
  supportsVerifiedRewind,
  targetedForkMeta,
  type InitializeMetadata,
  type SessionRpcRequest,
} from "../extension/tool-routing.ts";

function initialize(version: string, fork: unknown = {}, name = "Antigravity ACP Server"): InitializeMetadata {
  return {
    agentInfo: { name, version },
    agentCapabilities: {
      sessionCapabilities: { fork, resume: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } },
    },
  };
}

test("targeted fork requires a plain advertised capability from the exact official release identity", () => {
  for (const version of ["1.5.31", "1.5.32", "1.6.0", "2.0.0", "10.0.0"]) {
    assert.equal(supportsTargetedSessionFork(initialize(version)), true, version);
  }
  for (const version of ["0.50.100", "1.4.99", "1.5.30", "1.5.31-rc.1", "1.5.31+local", "1.5", "v1.5.31", "1.5.31\n"]) {
    assert.equal(supportsTargetedSessionFork(initialize(version)), false, version);
  }
  for (const fork of [null, true, false, [], "{}", new Date(0)]) {
    assert.equal(supportsTargetedSessionFork(initialize("1.5.31", fork)), false, String(fork));
  }
  assert.equal(supportsTargetedSessionFork({ agentInfo: { name: "Antigravity ACP Server", version: "1.5.31" } }), false);
  assert.equal(supportsTargetedSessionFork(undefined), false);
  assert.equal(supportsTargetedSessionFork(initialize("1.5.31", {}, "antigravity-acp")), false);
  assert.equal(supportsTargetedSessionFork(initialize("1.5.31", {}, "Another ACP Server")), false);
});

test("general rewind needs this profile's live evidence for the exact capable server build", t => {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "omp-rewind-evidence-"));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const file = path.join(stateDir, "warm-rewind-verified.json");
  const server = initialize("1.5.32");
  const proof = { version: 1, agentName: "Antigravity ACP Server", agentVersion: "1.5.32" };
  assert.equal(supportsVerifiedRewind(server, stateDir), false);
  writeFileSync(file, JSON.stringify(proof));
  assert.equal(supportsVerifiedRewind(server, stateDir), true);
  assert.equal(supportsVerifiedRewind(server, path.join(stateDir, "other")), false);
  assert.equal(supportsVerifiedRewind(initialize("1.5.33"), stateDir), false);
  assert.equal(supportsVerifiedRewind(initialize("1.5.32", null), stateDir), false);
  for (const invalid of ["{", "null", "{}", JSON.stringify({ ...proof, version: 2 }),
    JSON.stringify({ ...proof, agentName: "another server" }), JSON.stringify({ ...proof, extra: true })]) {
    writeFileSync(file, invalid);
    assert.equal(supportsVerifiedRewind(server, stateDir), false);
  }
});

test("fork message IDs are canonical step identifiers within the safe integer range", () => {
  for (const id of ["step-0", "step-1", "step-9007199254740991"]) {
    assert.equal(isCanonicalForkMessageId(id), true, id);
  }
  for (const id of ["step-00", "step-01", "step--1", "step-+1", "step-1.0", "step-1e2", "step-1\n", " step-1",
    "step-١", "STEP-1", "step-9007199254740992", "step-99999999999999999999999999999999999", "", 12, null, undefined]) {
    assert.equal(isCanonicalForkMessageId(id), false, String(id));
  }
});

test("both prompt policies keep the fork target while composing tool routing", () => {
  const request: SessionRpcRequest = {
    cwd: "/fixture",
    mcpServers: [{ name: "pi-bridge" }],
    _meta: {
      ...targetedForkMeta("step-12"),
      antigravity: { systemPrompt: { append: "inherited policy" }, eagerMcpServers: ["other-bridge"] },
    },
  };
  for (const includeSystemPrompt of [true, false]) {
    const routed = sessionRoutingRequest(request, initialize("1.5.31"), "disabled", "replacement policy",
      "main", true, [], { includeSystemPrompt });
    assert.deepEqual(routed._meta?.jetbrains, { air: { fork: { messageId: "step-12" } } });
    assert.deepEqual(routed._meta?.antigravity?.enabledTools, []);
    assert.deepEqual(routed._meta?.antigravity?.eagerMcpServers, ["other-bridge", "pi-bridge"]);
    const append = routed._meta?.antigravity?.systemPrompt?.append;
    if (includeSystemPrompt) {
      assert.match(append ?? "", /replacement policy/);
      assert.doesNotMatch(append ?? "", /inherited policy/);
    } else {
      assert.equal(routed._meta?.antigravity?.systemPrompt, undefined);
    }
  }
});
