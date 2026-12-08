import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { AntigravityRuntime } from "../extension/runtime.mjs";

async function withIsolatedHome(run: (home: string) => Promise<void>): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "omp-runtime-logout-"));
  const savedHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = home;
  try {
    await run(home);
  } finally {
    if (savedHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = savedHome;
    await fs.rm(home, { recursive: true, force: true });
  }
}

function testRuntime(
  sessionStore: { clear: () => Promise<void> },
  activeConnections: Set<{ process: { alive: boolean } }> = new Set(),
): AntigravityRuntime {
  const runtime = Object.create(AntigravityRuntime.prototype) as AntigravityRuntime;
  Object.assign(runtime, {
    disposed: false,
    quotaCache: undefined,
    quotaCacheOwner: undefined,
    closeBindings: async () => {},
    activeConnections,
    sessionStore,
  });
  return runtime;
}

async function writeToken(home: string): Promise<string> {
  const directory = path.join(home, "antigravity-acp");
  await fs.mkdir(directory, { recursive: true });
  const token = path.join(directory, "acp_token.json");
  await fs.writeFile(token, '{"refresh_token":"keep"}\n');
  return token;
}

test("runtime logout leaves credentials and sessions untouched while an owned process survives close", async () => {
  await withIsolatedHome(async home => {
    const token = await writeToken(home);
    let sessionClears = 0;
    const runtime = testRuntime(
      { clear: async () => { sessionClears++; } },
      new Set([{ process: { alive: true } }]),
    );

    await assert.rejects(runtime.logout(), /still running; credentials were not removed/);
    assert.equal(sessionClears, 0, "the session store must not be cleared either");
    assert.equal(await fs.readFile(token, "utf8"), '{"refresh_token":"keep"}\n');
  });
});

test("runtime logout can leave shared state for the global coordinator", async () => {
  await withIsolatedHome(async home => {
    const token = await writeToken(home);
    let sessionClears = 0;
    const runtime = testRuntime({ clear: async () => { sessionClears++; } });

    await runtime.logout({ clearSharedState: false });

    assert.equal(sessionClears, 0);
    assert.equal(await fs.readFile(token, "utf8"), '{"refresh_token":"keep"}\n');
  });
});

test("standalone runtime logout clears shared state by default", async () => {
  await withIsolatedHome(async home => {
    const token = await writeToken(home);
    let sessionClears = 0;
    const runtime = testRuntime({ clear: async () => { sessionClears++; } });

    await runtime.logout();

    assert.equal(sessionClears, 1);
    await assert.rejects(fs.access(token));
  });
});
