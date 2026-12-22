import assert from "node:assert/strict";
import { test } from "node:test";
import {
  isCanonicalForkMessageId,
  sessionRoutingRequest,
  targetedForkMeta,
  type InitializeMetadata,
  type SessionRpcRequest,
} from "../extension/tool-routing.ts";

const initialize: InitializeMetadata = {
  agentInfo: { name: "Antigravity ACP Server", version: "2.0.0" },
  agentCapabilities: {
    sessionCapabilities: { resume: {} },
    _meta: { antigravity: { systemPrompt: { append: true } } },
  },
};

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
    const routed = sessionRoutingRequest(request, initialize, "disabled", "replacement policy",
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
