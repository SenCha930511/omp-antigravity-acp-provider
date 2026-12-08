import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AntigravityRuntime } from "../extension/runtime.mjs";

test("runtime logout leaves credentials and sessions untouched while an owned process survives close", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-logout-"));
  const savedHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = home;
  try {
    const directory = path.join(home, "antigravity-acp");
    await fs.mkdir(directory, { recursive: true });
    const token = path.join(directory, "acp_token.json");
    await fs.writeFile(token, '{"refresh_token":"keep"}\n');

    let sessionClears = 0;
    const runtime = Object.create(AntigravityRuntime.prototype) as AntigravityRuntime;
    Object.assign(runtime, {
      disposed: false,
      quotaCache: undefined,
      quotaCacheOwner: undefined,
      closeBindings: async () => {},
      activeConnections: new Set([{ process: { alive: true } }]),
      sessionStore: { clear: async () => { sessionClears++; } },
    });

    await assert.rejects(runtime.logout(), /still running; credentials were not removed/);
    assert.equal(sessionClears, 0, "the session store must not be cleared either");
    assert.equal(await fs.readFile(token, "utf8"), '{"refresh_token":"keep"}\n');
  } finally {
    if (savedHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
});