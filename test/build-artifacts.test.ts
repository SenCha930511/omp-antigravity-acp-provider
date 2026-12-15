import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";

const bundle = path.resolve("extension/runtime.mjs");
const built = fs.existsSync(bundle);

test("built writer classifies quota failures before OMP decides to retry", { skip: !built }, async () => {
  const { PiEventWriter } = await import("../extension/runtime.mjs");
  const writer = new PiEventWriter({ api: "acp", provider: "antigravity-acp-provider", id: "test" });
  writer.fail(new Error("You exceeded your monthly limit"));
  const events: any[] = [];
  for await (const event of writer.stream) events.push(event);
  const failure = events.find(event => event.type === "error");
  assert.match(failure.error.errorMessage, /quota exceeded/);
});

test("built MCP bridge disables Node server timeouts", { skip: !built }, async () => {
  const { PiMcpBridge } = await import("../extension/runtime.mjs");
  const bridge = new PiMcpBridge({
    tools: [{ name: "read", label: "Read", description: "fixture", parameters: { type: "object", properties: {} } }],
    onCall: async () => ({ content: [] }),
  });
  try {
    await bridge.start();
    const server = (bridge as unknown as {
      server: { keepAliveTimeout: number; requestTimeout: number; headersTimeout: number };
    }).server;
    assert.equal(server.keepAliveTimeout, 0);
    assert.equal(server.requestTimeout, 0);
    assert.equal(server.headersTimeout, 0);
  } finally {
    await bridge.close();
  }
});

test("built runtime passes the full-context estimate to the final usage projection", { skip: !built }, async () => {
  const { usageFromPrompt } = await import("../extension/runtime.mjs");
  const response = { stopReason: "end_turn", usage: { inputTokens: 10, outputTokens: 2, totalTokens: 12 } };
  const estimated = usageFromPrompt(response, 123_456);
  assert.equal(estimated.contextTokens, 123_456);
  assert.equal(estimated.contextTokensSource, "estimate");
  const server = usageFromPrompt({ ...response, _meta: { ompContextTokens: 999 } }, 123_456);
  assert.equal(server.contextTokens, 999);
  assert.equal(server.contextTokensSource, "server");
});

test("final-response usage call sites pass the OMP fallback context estimate", () => {
  const text = fs.readFileSync(path.resolve("extension/runtime/runtime.ts"), "utf8");
  const calls = text.match(/const promptUsage = usageFromPrompt\(response[^)]*\);/g) ?? [];
  assert.equal(calls.length, 2, "both final-response paths must project usage");
  for (const call of calls) {
    assert.equal(call, "const promptUsage = usageFromPrompt(response, binding.ompFallbackContextTokens);");
  }
});

test("built supervisor launches adapter-generated Windows wrappers", { skip: !built }, () => {
  const text = fs.readFileSync(path.resolve("extension/assets/src/acp/supervisor.mjs"), "utf8");
  assert.ok(text.includes('const windowsBatch = process.platform === "win32" && /\\.(?:cmd|bat)$/iu.test(agentCommand);'));
  assert.ok(text.includes("windowsVerbatimArguments: true"));
});

test("built bundle drops non-English zod locales", { skip: !built }, () => {
  const text = fs.readFileSync(bundle, "utf8");
  assert.doesNotMatch(text, /zh-CN/);
  assert.doesNotMatch(text, /ja-JP/);
});

test("built bundle lazy-loads the zip archive chunk", { skip: !built }, async () => {
  const text = fs.readFileSync(bundle, "utf8");
  assert.match(text, /await import\("\.\/assets\/zip-archive\.mjs"\)/);
  const chunk = path.resolve("extension/assets/zip-archive.mjs");
  assert.equal(fs.existsSync(chunk), true);
  const archive = await import(pathToFileURL(chunk).href);
  assert.equal(typeof archive.Open?.file, "function");
});

test("built shared daemon is self-contained and preserves Windows batch wrapping", { skip: !built }, () => {
  const daemon = path.resolve("extension/assets/src/acp/shared-daemon.mjs");
  assert.equal(fs.existsSync(daemon), true);
  const text = fs.readFileSync(daemon, "utf8");
  assert.ok(text.includes("windowsVerbatimArguments: true"));
  const imports = [...text.matchAll(/^\s*import\s+[^"']*from\s+["']([^"']+)["']/gm)].map(m => m[1]);
  assert.ok(imports.length > 0, "expected built-in node imports");
  assert.ok(imports.every(spec => spec?.startsWith("node:")), `shared daemon must only import node: built-ins, got ${JSON.stringify(imports)}`);
});
