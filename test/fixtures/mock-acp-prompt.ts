import assert from "node:assert/strict";
import type { CancelNotification, PromptRequest, PromptResponse } from "@agentclientprotocol/sdk/unstable";
import type { AntigravityAcpConnection } from "../../extension/runtime/acp/connection.ts";

export function mockAcpPrompt(
  connection: AntigravityAcpConnection,
  prompt: (request: PromptRequest) => Promise<PromptResponse>,
  cancel?: (notification: CancelNotification) => Promise<void>,
): void {
  Object.defineProperty(connection, "connection", { value: { agent: {
    async request(method: string, params: PromptRequest) {
      assert.equal(method, "session/prompt");
      return prompt(params);
    },
    async notify(method: string, params: CancelNotification) {
      assert.equal(method, "session/cancel");
      assert.ok(cancel, "unexpected session/cancel");
      return cancel(params);
    },
  } } });
}
