import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { AntigravityAcpConnection } from "../extension/runtime/acp/connection.ts";
import { quotaFromPrompt } from "../extension/runtime/status.ts";
import { fetchCliQuota } from "../extension/usage-accounting.ts";
import { resolveCommandProbe } from "../extension/runtime/launch.ts";
import type { PromptResponse } from "@agentclientprotocol/sdk";

test("the base ACP connection can wait for an advertised /usage command", async () => {
  const connection = Object.create(AntigravityAcpConnection.prototype) as AntigravityAcpConnection;
  Object.assign(connection, { usageCommands: new Set<string>(), usageCommandWaiters: new Map() });
  const waiting = connection.waitForUsageCommand("session", 1_000);
  const update = connection as unknown as {
    updateUsageCommands(sessionId: string, commands: readonly { name: string }[]): void;
  };
  update.updateUsageCommands("session", [{ name: "usage" }]);
  assert.equal(await waiting, true);
  assert.equal(await connection.waitForUsageCommand("session", 0), true);
});

test("CLI quota runs the selected CLI's print-mode /usage without an ACP connection", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-"));
  const cli = path.join(directory, "agy");
  const argsFile = path.join(directory, "args");
  fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t40%%\\t2026-11-14T13:50:05Z\\n'\n`);
  fs.chmodSync(cli, 0o755);
  try {
    const snapshot = await fetchCliQuota(cli);
    assert.deepEqual(snapshot.groups, [{
      displayName: "Gemini Models",
      buckets: [{ window: "weekly", remainingFraction: 0.4, resetTime: "2026-11-14T13:50:05.000Z" }],
    }]);
    assert.deepEqual(fs.readFileSync(argsFile, "utf8").trim().split("\n"), ["--app_data_dir=antigravity-acp", "-p", "/usage"]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI quota disables agy auto-update by default and runs in the isolated quota temp dir", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-env-"));
  const cli = path.join(directory, "agy");
  const recordFile = path.join(directory, "record");
  fs.writeFileSync(cli, `#!/bin/sh\nprintf '%s\\n%s\\n' "\${AGY_CLI_DISABLE_AUTO_UPDATE:-}" "$(pwd)" > '${recordFile}'\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t40%%\\n'\n`);
  fs.chmodSync(cli, 0o755);
  const previous = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
  try {
    await fetchCliQuota(cli);
    const [disableUpdate, probeCwd] = fs.readFileSync(recordFile, "utf8").trim().split("\n");
    assert.equal(disableUpdate, "true");
    assert.ok(path.basename(probeCwd!).startsWith("omp-antigravity-acp-quota-"), `expected ephemeral quota dir, got ${probeCwd}`);
    assert.equal(fs.existsSync(probeCwd!), false, "ephemeral quota dir must be removed after fetchCliQuota");

    process.env.AGY_CLI_DISABLE_AUTO_UPDATE = "false";
    await fetchCliQuota(cli);
    const [preserved] = fs.readFileSync(recordFile, "utf8").trim().split("\n");
    assert.equal(preserved, "false", "explicit AGY_CLI_DISABLE_AUTO_UPDATE must be preserved");
  } finally {
    if (previous === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = previous;
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI quota probe runs in its own session, away from OMP's terminal", { skip: process.platform === "win32" }, async () => {
  // An agy profile without a login makes `-p /usage` read a pasted code from
  // /dev/tty, which steals keystrokes from the interactive OMP session. A
  // detached child leads a new session (pgid == pid) with no controlling terminal.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-session-"));
  const cli = path.join(directory, "agy");
  const idsFile = path.join(directory, "ids");
  fs.writeFileSync(cli, `#!/bin/sh\nps -o pid= -o pgid= -p $$ > '${idsFile}'\nprintf 'Gemini Models\\tWeekly Limit Remaining\\t40%%\\n'\n`);
  fs.chmodSync(cli, 0o755);
  try {
    await fetchCliQuota(cli);
    const [pid, pgid] = fs.readFileSync(idsFile, "utf8").trim().split(/\s+/u).map(Number);
    assert.ok(Number.isInteger(pid) && pid > 0, "the probe reported its pid");
    assert.equal(pgid, pid, "the probe must lead its own process group and session");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("an aborted CLI quota probe stops its whole process group", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-abort-"));
  const cli = path.join(directory, "agy");
  const helperFile = path.join(directory, "helper");
  // Stand-in for an agy waiting on sign-in: it starts a helper and blocks.
  fs.writeFileSync(cli, `#!/bin/sh\nsleep 30 &\necho $! > '${helperFile}'\nsleep 30\n`);
  fs.chmodSync(cli, 0o755);
  const controller = new AbortController();
  try {
    const pending = fetchCliQuota(cli, controller.signal);
    // Real child processes: poll their observable effects (bounded) instead of fake timers.
    for (let i = 0; i < 100 && !fs.existsSync(helperFile); i++) await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort(new Error("quota read cancelled"));
    await assert.rejects(pending, /quota read cancelled/);
    const helper = Number(fs.readFileSync(helperFile, "utf8").trim());
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(helper, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch { alive = false; }
    }
    assert.equal(alive, false, "the helper the probe started must not outlive the cancelled read");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a group member that ignores SIGTERM is killed once the stopped probe exits", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-stubborn-"));
  const cli = path.join(directory, "agy");
  const helperFile = path.join(directory, "helper");
  // The helper ignores SIGTERM and holds none of the probe's pipes, so the
  // probe's "close" arrives as soon as the leader exits on SIGTERM.
  fs.writeFileSync(cli, `#!/bin/sh\nsh -c "trap '' TERM; while :; do sleep 1; done" </dev/null >/dev/null 2>&1 &\necho $! > '${helperFile}'\nsleep 30\n`);
  fs.chmodSync(cli, 0o755);
  const controller = new AbortController();
  try {
    const pending = fetchCliQuota(cli, controller.signal);
    // Real child processes: poll their observable effects (bounded) instead of fake timers.
    for (let i = 0; i < 100 && !fs.existsSync(helperFile); i++) await new Promise(resolve => setTimeout(resolve, 20));
    controller.abort(new Error("quota read cancelled"));
    await assert.rejects(pending, /quota read cancelled/);
    const helper = Number(fs.readFileSync(helperFile, "utf8").trim());
    let alive = true;
    for (let i = 0; i < 50 && alive; i++) {
      try { process.kill(helper, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch { alive = false; }
    }
    if (alive) process.kill(helper, "SIGKILL");
    assert.equal(alive, false, "a member that ignored SIGTERM must not outlive the probe");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("a pre-aborted read never starts the CLI, and a missing CLI rejects", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-edges-"));
  const cli = path.join(directory, "agy");
  const startedFile = path.join(directory, "started");
  fs.writeFileSync(cli, `#!/bin/sh\ntouch '${startedFile}'\nsleep 30\n`);
  fs.chmodSync(cli, 0o755);
  try {
    await assert.rejects(fetchCliQuota(cli, AbortSignal.abort(new Error("already cancelled"))), /already cancelled/);
    await assert.rejects(fetchCliQuota(path.join(directory, "missing-agy")), /ENOENT/);
    assert.equal(fs.existsSync(startedFile), false, "an already-cancelled read must not spawn the CLI");
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI quota fails fast and kills the process group on an interactive OAuth prompt", { skip: process.platform === "win32" }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-oauth-prompt-"));
  const cli = path.join(directory, "agy");
  const helperFile = path.join(directory, "helper");
  fs.writeFileSync(cli, [
    "#!/bin/sh",
    "sleep 30 &",
    `echo $! > '${helperFile}'`,
    "echo 'Authentication required. Please visit the URL to log in:' >&2",
    "echo '  https://accounts.google.com/o/oauth2/auth?client_id=fixture' >&2",
    "sleep 30",
    "",
  ].join("\n"));
  fs.chmodSync(cli, 0o755);
  const startedAt = Date.now();
  try {
    await assert.rejects(fetchCliQuota(cli), /interactive sign-in/i);
    const elapsed = Date.now() - startedAt;
    assert.ok(elapsed < 5_000, `expected fast rejection on interactive OAuth prompt, took ${elapsed}ms`);
    if (fs.existsSync(helperFile)) {
      const helper = Number(fs.readFileSync(helperFile, "utf8").trim());
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try { process.kill(helper, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch { alive = false; }
      }
      if (alive) process.kill(helper, "SIGKILL");
      assert.equal(alive, false, "the sleeping child must be killed with the probe process group");
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("CLI quota OAuth prompt detection handles large stderr chunks, v2 URLs, stdout prompts, and ignores benign mentions", { skip: process.platform === "win32" }, async () => {
  const cases: Array<{ name: string; script: string; expectReject: boolean }> = [
    {
      name: "prompt followed by >= 5000 bytes in one stderr chunk",
      script: [
        "#!/bin/sh",
        `node -e 'process.stderr.write("Authentication required. Please visit the URL to log in:\\n" + "x".repeat(5200))'`,
        "sleep 30",
        "",
      ].join("\n"),
      expectReject: true,
    },
    {
      name: "v2 oauth url with code_challenge",
      script: [
        "#!/bin/sh",
        "echo 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&code_challenge=xyz' >&2",
        "sleep 30",
        "",
      ].join("\n"),
      expectReject: true,
    },
    {
      name: "prompt written to stdout",
      script: [
        "#!/bin/sh",
        "echo 'Authentication required. Please visit the URL to log in:'",
        "sleep 30",
        "",
      ].join("\n"),
      expectReject: true,
    },
    {
      name: "benign debug mention without code_challenge or prompt wording",
      script: [
        "#!/bin/sh",
        "echo 'debug: token endpoint uses accounts.google.com/o/oauth2/auth for oauth' >&2",
        "printf 'Gemini Models\\tWeekly Limit Remaining\\t50%%\\n'",
        "",
      ].join("\n"),
      expectReject: false,
    },
  ];
  for (const subcase of cases) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cli-quota-prompt-case-"));
    const cli = path.join(directory, "agy");
    fs.writeFileSync(cli, subcase.script);
    fs.chmodSync(cli, 0o755);
    const startedAt = Date.now();
    try {
      if (subcase.expectReject) {
        await assert.rejects(fetchCliQuota(cli), /interactive sign-in/i, subcase.name);
        assert.ok(Date.now() - startedAt < 5_000, `${subcase.name}: expected fast rejection`);
      } else {
        const snapshot = await fetchCliQuota(cli);
        assert.equal(snapshot.groups[0]?.buckets[0]?.remainingFraction, 0.5, subcase.name);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("Windows .cmd quota goes through cmd.exe without shell mode or losing arguments", () => {
  const cli = "C:\\Program Files (x86)\\Team & Tools\\agy.cmd";
  const args = ["--app_data_dir=antigravity-acp", "-p", "/usage"];
  assert.deepEqual(resolveCommandProbe(cli, args, "win32"), {
    command: process.env.ComSpec ?? "cmd.exe",
    args: ["/d", "/s", "/e:on", "/v:off", "/c", `call "${cli}"`, ...args],
  });
  assert.deepEqual(resolveCommandProbe(cli, args, "darwin"), { command: cli, args });
  assert.throws(() => resolveCommandProbe("C:\\Users\\%jane%\\agy.cmd", [], "win32"), /percent signs/);
  assert.deepEqual(resolveCommandProbe("~/bin/100%/agy", args, "darwin"), { command: "~/bin/100%/agy", args });
});

const quotaPrompt = (quota: Record<string, unknown>): PromptResponse =>
  ({ stopReason: "end_turn", _meta: { quota } }) as unknown as PromptResponse;

test("numeric quota resets keep valid values and omit malformed ones without throwing", () => {
  const seconds = quotaFromPrompt(quotaPrompt({ remainingRequests: 12, requestLimit: 100, resetTimestamp: 1_700_000_000 }));
  assert.equal(seconds?.remaining, 12);
  assert.equal(seconds?.limit, 100);
  assert.equal(seconds?.resetAt, new Date(1_700_000_000_000).toISOString());

  const milliseconds = quotaFromPrompt(quotaPrompt({ resetAt: 1_700_000_000_000 }));
  assert.equal(milliseconds?.resetAt, new Date(1_700_000_000_000).toISOString());

  const unsafe = quotaFromPrompt(quotaPrompt({ remainingRequests: 3, requestLimit: 10, resetTimestamp: 1e20 }));
  assert.deepEqual(unsafe, { remaining: 3, limit: 10 }, "an unsafe reset must not discard remaining/limit metadata");

  const outOfRange = quotaFromPrompt(quotaPrompt({ remaining: 1, resetAt: 8.64e15 + 1 }));
  assert.deepEqual(outOfRange, { remaining: 1 });

  const notFinite = quotaFromPrompt(quotaPrompt({ remaining: 2, resetAt: Number.POSITIVE_INFINITY }));
  assert.deepEqual(notFinite, { remaining: 2 });

  assert.equal(quotaFromPrompt(quotaPrompt({ resetAt: "2026-11-14T13:50:00.000Z" }))?.resetAt,
    "2026-11-14T13:50:00.000Z", "string timestamps remain valid");
});
