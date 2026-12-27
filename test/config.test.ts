import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadAdapterConfig, loadRuntimeSourcePreference, parseSharedDaemonIdleMs, readOmpApprovalMode, resolveAdapterPermissionMode, resolveSharedDaemonEnabled, saveAdapterPermissionMode, updateAdapterConfig } from "../extension/adapter-config.ts";
import { legacyGeminiHomeFromEnv } from "../extension/account-store.ts";
import { withConfigLock } from "../extension/fs-atomic.ts";
import { registerOmpAdapter } from "../extension/index.ts";
import { keychain, secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import { createAntigravityArgumentCompletions, createAntigravityCommandHandler, type CommandControllerDeps, type RuntimeBundleView } from "../extension/commands.ts";
import {
  loadConfig,
  migrateLegacyConfig,
  resolveDefaultPiConfigPath,
  resolveLegacyGeminiConfigPath,
  resolvePiAgentDir,
  savePermissionMode,
  saveRuntimeUpdateMode,
} from "../extension/runtime/config.ts";

test("runtime permission config round-trips every supported mode", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-runtime-config-"));
  const file = path.join(directory, "config.json");
  try {
    for (const mode of ["default", "auto_edit", "accept-edits", "yolo"] as const) {
      savePermissionMode(mode, file);
      assert.equal(loadConfig(file).permissions, mode);
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("runtimeSource defaults to auto and survives permission updates", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-config-"));
  const file = path.join(directory, "config.json");
  try {
    assert.equal(loadRuntimeSourcePreference(directory), "auto");
    assert.equal(loadAdapterConfig(file).runtimeSource, "auto");
    assert.equal(loadAdapterConfig(file).permissions, "follow");
    fs.writeFileSync(file, JSON.stringify({ runtimeSource: "cli" }));
    assert.equal(loadRuntimeSourcePreference(directory), "cli");
    assert.equal(loadAdapterConfig(file).runtimeSource, "cli");
    saveAdapterPermissionMode("default", file);
    assert.equal(loadAdapterConfig(file).permissions, "default");
    assert.equal(loadAdapterConfig(file).runtimeSource, "cli");
    assert.throws(() => updateAdapterConfig(file, { runtimeSource: "invalid" } as never), /runtimeSource must be "auto", "cli", "managed", or "managed-acp"/);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).runtimeSource, "cli", "an invalid update must not be written");
    fs.writeFileSync(file, JSON.stringify({ runtimeSource: "managed-acp" }));
    assert.equal(loadRuntimeSourcePreference(directory), "managed-acp");
    assert.equal(loadAdapterConfig(file).runtimeSource, "managed-acp");
    fs.writeFileSync(file, JSON.stringify({ permissions: "invalid", runtimeSource: "cli" }));
    assert.equal(loadAdapterConfig(file).permissions, "follow");
    updateAdapterConfig(file, { runtimeSource: "auto" });
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).permissions, "follow", "an invalid permission value is normalized before write");
    fs.writeFileSync(file, JSON.stringify({ runtimeSource: "invalid" }));
    assert.throws(() => loadAdapterConfig(file), /runtimeSource must be "auto", "cli", "managed", or "managed-acp"/);
    assert.throws(() => loadRuntimeSourcePreference(directory), /runtimeSource must be "auto", "cli", "managed", or "managed-acp"/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("follow mode reads OMP tools.approvalMode with project overrides", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-follow-permission-"));
  const agent = path.join(root, "agent");
  const project = path.join(root, "project");
  try {
    fs.mkdirSync(agent, { recursive: true });
    fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
    fs.writeFileSync(path.join(agent, "config.yml"), "tools:\n  approvalMode: yolo\n");
    assert.equal(readOmpApprovalMode(agent, project), "yolo");
    assert.equal(resolveAdapterPermissionMode("follow", agent, project), "yolo");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--approval-mode", "write"]), "write");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--auto-approve"]), "yolo");

    fs.writeFileSync(path.join(project, ".omp", "config.yml"), "tools:\n  approvalMode: write\n");
    assert.equal(resolveAdapterPermissionMode("follow", agent, project), "auto_edit");

    fs.writeFileSync(path.join(agent, "config.yml"), "tools: { approvalMode: 'always-ask' }\n");
    fs.rmSync(path.join(project, ".omp", "config.yml"));
    assert.equal(resolveAdapterPermissionMode("follow", agent, project), "default");

    assert.equal(resolveAdapterPermissionMode("default", agent, project), "default");
    assert.equal(resolveAdapterPermissionMode("yolo", agent, project), "yolo");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("OMP approval mode loads CLI config overlays in order", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-follow-overlay-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agent = path.join(root, "agent");
  const project = path.join(root, "project");
  fs.mkdirSync(agent);
  fs.mkdirSync(path.join(project, ".omp"), { recursive: true });
  fs.writeFileSync(path.join(agent, "config.yml"), "tools:\n  approvalMode: yolo\n");
  fs.writeFileSync(path.join(project, ".omp", "config.yml"), "tools:\n  approvalMode: write\n");
  fs.writeFileSync(path.join(project, "a.yml"), "tools:\n  approvalMode: always-ask\n");
  fs.writeFileSync(path.join(project, "b.yml"), "tools:\n  approvalMode: always-ask-cached\n");

  await t.test("relative overlays override agent and project config; the last overlay wins", () => {
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config", "a.yml"]), "always-ask");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config", "a.yml", "--config=b.yml"]), "always-ask-cached");
  });

  await t.test("explicit approval flags override overlays", () => {
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--approval-mode", "write", "--config=a.yml"]), "write");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config=a.yml", "--auto-approve"]), "yolo");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--auto-approve", "--approval-mode", "always-ask"]), "always-ask");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--approval-mode", "write", "--approval-mode=always-ask"]), "always-ask");
  });

  await t.test("missing and unreadable overlays leave earlier settings intact", () => {
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config", "missing.yml"]), "write");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config=a.yml", "--config", ".omp"]), "always-ask");
  });

  await t.test("overlays expand a home prefix and stop at the CLI terminator", t => {
    t.mock.method(os, "homedir", () => project);
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config=~/a.yml"]), "always-ask");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config", "~\\b.yml"]), "always-ask-cached");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config=a.yml", "--", "--config=b.yml", "--auto-approve"]), "always-ask");
  });

  await t.test("each config layer overrides the previous layer", () => {
    fs.writeFileSync(path.join(agent, "config.yaml"), "tools:\n  approvalMode: always-ask\n");
    assert.equal(readOmpApprovalMode(agent, root, []), "always-ask");
    assert.equal(readOmpApprovalMode(agent, project, []), "write");
    fs.writeFileSync(path.join(project, ".omp", "config.yaml"), "tools:\n  approvalMode: yolo\n");
    assert.equal(readOmpApprovalMode(agent, project, []), "yolo");
    assert.equal(readOmpApprovalMode(agent, project, ["omp", "--config=a.yml"]), "always-ask");
  });

  await t.test("quoted YAML keys and JSON overlays override global yolo", () => {
    const quotedRoot = path.join(project, "quoted-root.yml");
    const quotedChild = path.join(project, "quoted-child.yml");
    const singleQuoted = path.join(project, "single-quoted.yml");
    const jsonOverlay = path.join(project, "json-overlay.yml");
    fs.writeFileSync(quotedRoot, "\"tools\":\n  approvalMode: always-ask\n");
    fs.writeFileSync(quotedChild, "tools:\n  \"approvalMode\": always-ask\n");
    fs.writeFileSync(singleQuoted, "'tools':\n  'approvalMode': write\n");
    fs.writeFileSync(jsonOverlay, JSON.stringify({ tools: { approvalMode: "always-ask-cached" } }));
    assert.equal(readOmpApprovalMode(agent, root, ["omp", "--config", quotedRoot]), "always-ask");
    assert.equal(readOmpApprovalMode(agent, root, ["omp", "--config", quotedChild]), "always-ask");
    assert.equal(readOmpApprovalMode(agent, root, ["omp", "--config", singleQuoted]), "write");
    assert.equal(readOmpApprovalMode(agent, root, ["omp", "--config", jsonOverlay]), "always-ask-cached");
  });
});

test("command settings default and update without dropping unset fields", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-config-"));
  const file = path.join(directory, "config.json");
  try {
    const defaults = loadAdapterConfig(file);
    assert.equal(defaults.nativeTools, "disabled");
    assert.equal(defaults.debugToolUpdates, false);
    assert.equal(defaults.usageMode, "off");
    assert.equal(defaults.diagnostics, false);
    fs.writeFileSync(file, JSON.stringify({
      nativeTools: "disabled",
      debugToolUpdates: true,
      usageMode: "auto",
      diagnostics: true,
    }));
    const parsed = loadAdapterConfig(file);
    assert.equal(parsed.nativeTools, "disabled");
    assert.equal(parsed.debugToolUpdates, true);
    assert.equal(parsed.usageMode, "auto");
    assert.equal(parsed.diagnostics, true);
    updateAdapterConfig(file, { usageMode: "off" });
    const updated = loadAdapterConfig(file);
    assert.equal(updated.nativeTools, "disabled");
    assert.equal(updated.debugToolUpdates, true);
    assert.equal(updated.usageMode, "off");
    assert.equal(updated.diagnostics, true);
    fs.writeFileSync(file, JSON.stringify({ nativeTools: "search" }));
    assert.equal(loadAdapterConfig(file).nativeTools, "search");
    fs.writeFileSync(file, JSON.stringify({ nativeTools: "invalid" }));
    assert.throws(() => loadAdapterConfig(file), /nativeTools must be prefer, disabled, or search/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("adapter startup preserves permissions from either legacy config location", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-legacy-permissions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const keys = ["HOME", "PI_CODING_AGENT_DIR", "PI_CONFIG_DIR", "GEMINI_HOME"] as const;
  const previousEnv = new Map(keys.map(key => [key, process.env[key]]));
  const previousKeychain = keychain.present;
  const previousSecretPresent = secretService.present;
  const previousSecretRemove = secretService.remove;
  secretService.present = async () => false;
  secretService.remove = async () => undefined;
  for (const pathOfLegacy of [resolveDefaultPiConfigPath, resolveLegacyGeminiConfigPath]) {
    const state = path.join(root, String(pathOfLegacy.name), "agent", "antigravity-acp-provider");
    const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
    let command: ((args: string, ctx: OmpCommandContext) => Promise<void>) | undefined;
    const notices: string[] = [];
    const ctx: OmpCommandContext = { ui: { notify: message => { notices.push(message); } } };
    try {
      process.env.HOME = root;
      process.env.PI_CODING_AGENT_DIR = path.dirname(state);
      delete process.env.PI_CONFIG_DIR;
      process.env.GEMINI_HOME = path.join(root, String(pathOfLegacy.name), "gemini");
      keychain.present = async () => false;
      const legacy = pathOfLegacy();
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.writeFileSync(legacy, JSON.stringify({ permissions: "default" }));
      await registerOmpAdapter({
        on: (name, handler) => { hooks.set(name, handler); },
        registerTool() {},
        registerProvider() {},
        registerCommand: (_name, value) => { command = value.handler; },
      }, state);
      await hooks.get("session_shutdown")?.({}, ctx);
      assert.ok(command);
      await command("account", ctx);
      assert.match(notices.at(-1) ?? "", /Permission:\s+default/);
      assert.equal(JSON.parse(fs.readFileSync(path.join(state, "config.json"), "utf8")).permissions, "default");
    } finally {
      await hooks.get("session_shutdown")?.({}, ctx).catch(() => {});
      for (const key of keys) {
        const value = previousEnv.get(key);
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      keychain.present = previousKeychain;
      secretService.present = previousSecretPresent;
      secretService.remove = previousSecretRemove;
    }
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test("sharedDaemon defaults to false, validates booleans, and honors env overrides", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shared-daemon-config-"));
  const file = path.join(directory, "config.json");
  try {
    assert.equal(loadAdapterConfig(file).sharedDaemon, false);
    updateAdapterConfig(file, { sharedDaemon: true });
    assert.equal(loadAdapterConfig(file).sharedDaemon, true);
    // Preserved across unrelated updates.
    saveAdapterPermissionMode("yolo", file);
    assert.equal(loadAdapterConfig(file).sharedDaemon, true);
    // Rejects invalid types without overwriting disk state.
    assert.throws(() => updateAdapterConfig(file, { sharedDaemon: "yes" } as never), /sharedDaemon must be boolean/);
    assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).sharedDaemon, true);

    // Env precedence and fail-closed typo handling.
    assert.equal(resolveSharedDaemonEnabled(false, {}), false);
    assert.equal(resolveSharedDaemonEnabled(true, {}), true);
    assert.equal(resolveSharedDaemonEnabled(false, { OMP_ACP_SHARED_DAEMON: "1" }), true);
    assert.equal(resolveSharedDaemonEnabled(false, { OMP_ACP_SHARED_DAEMON: "true" }), true);
    assert.equal(resolveSharedDaemonEnabled(true, { OMP_ACP_SHARED_DAEMON: "off" }), false);
    assert.equal(resolveSharedDaemonEnabled(true, { OMP_ACP_SHARED_DAEMON: "0" }), false);
    assert.equal(resolveSharedDaemonEnabled(true, { OMP_ACP_SHARED_DAEMON: "bogus" }), false);
    assert.equal(resolveSharedDaemonEnabled(true, { OMP_ACP_SHARED_DAEMON: "" }), true);

    assert.equal(parseSharedDaemonIdleMs({}), 900_000);
    assert.equal(parseSharedDaemonIdleMs({ OMP_ACP_SHARED_DAEMON_IDLE_MS: "" }), 900_000);
    assert.equal(parseSharedDaemonIdleMs({ OMP_ACP_SHARED_DAEMON_IDLE_MS: "0" }), 0);
    assert.equal(parseSharedDaemonIdleMs({ OMP_ACP_SHARED_DAEMON_IDLE_MS: "1500" }), 1500);
    assert.throws(() => parseSharedDaemonIdleMs({ OMP_ACP_SHARED_DAEMON_IDLE_MS: "500" }), /OMP_ACP_SHARED_DAEMON_IDLE_MS/);
    assert.throws(() => parseSharedDaemonIdleMs({ OMP_ACP_SHARED_DAEMON_IDLE_MS: "-1" }), /OMP_ACP_SHARED_DAEMON_IDLE_MS/);
    assert.throws(() => parseSharedDaemonIdleMs({ OMP_ACP_SHARED_DAEMON_IDLE_MS: "nope" }), /OMP_ACP_SHARED_DAEMON_IDLE_MS/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("updating sparse adapter config preserves unknown keys and legacy defaults", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sparse-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "config.json");
  const existing = { runtimeSource: "cli", futureOption: { enabled: true } };
  const legacy = { nativeTools: "search", usageMode: "auto" } as const;
  fs.writeFileSync(file, JSON.stringify(existing));

  const updated = updateAdapterConfig(file, { sharedDaemon: true }, legacy);
  assert.equal(updated.sharedDaemon, true);
  assert.equal(updated.nativeTools, "search");
  assert.equal(updated.usageMode, "auto");
  const saved = fs.readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(saved), { ...existing, sharedDaemon: true });
  assert.deepEqual(loadAdapterConfig(file, legacy), updated);

  assert.throws(() => updateAdapterConfig(file, { sharedDaemon: "yes" } as never, legacy), {
    message: "sharedDaemon must be boolean",
  });
  assert.equal(fs.readFileSync(file, "utf8"), saved);
});

test("updating adapter config refuses to overwrite malformed or non-object JSON", t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-invalid-config-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "config.json");

  fs.writeFileSync(file, "{");
  assert.throws(() => updateAdapterConfig(file, { sharedDaemon: true }), SyntaxError);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  for (const contents of ["null", "[]", "true"]) {
    fs.writeFileSync(file, contents);
    assert.throws(() => updateAdapterConfig(file, { sharedDaemon: true }), /must be a JSON object/);
    assert.equal(fs.readFileSync(file, "utf8"), contents);
  }
});

function commandDeps(directory: string): CommandControllerDeps {
  const unexpected = () => assert.fail("Unexpected command dependency");
  return {
    configPath: path.join(directory, "config.json"),
    contextPath: path.join(directory, "context.json"),
    toolPolicyPath: path.join(directory, "omp-tools.json"),
    cleanup: {} as CommandControllerDeps["cleanup"],
    connections: new Set(),
    auth: { watchOmpCredentials() {} } as CommandControllerDeps["auth"],
    catalog: { currentModels: [] } as unknown as CommandControllerDeps["catalog"],
    prepareRuntime: unexpected,
    getContextSettings: unexpected,
    setContextSettings: unexpected,
    getToolPolicy: () => ({ nativeTools: "disabled", debugToolUpdates: false }),
    setToolPolicy: unexpected,
    setPermissionModeState: unexpected,
    getRuntimeForSession: unexpected,
    acquireRuntimeForSession: unexpected,
    peekRuntimeForSession: unexpected,
    getSavedSessionCount: unexpected,
    getPermissionMode: unexpected,
    getAllRuntimes: unexpected,
    closeAllRuntimes: unexpected,
    onModelsUpdated: unexpected,
  };
}

test("shared-daemon toggles the saved setting without acquiring a runtime", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-shared-daemon-command-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const deps = commandDeps(directory);
  const notices: string[] = [];
  const ctx: OmpCommandContext = { ui: { notify: (message, level) => {
    assert.equal(level, "info");
    notices.push(message);
  } } };
  const applied: boolean[] = [];
  let configured = false;
  let env: NodeJS.ProcessEnv = {};
  deps.setSharedDaemon = async enabled => {
    assert.deepEqual(JSON.parse(fs.readFileSync(deps.configPath, "utf8")), { sharedDaemon: enabled });
    await Promise.resolve();
    configured = enabled;
    applied.push(enabled);
  };
  deps.isSharedDaemonEnabled = () => resolveSharedDaemonEnabled(configured, env);
  const handler = createAntigravityCommandHandler(deps);
  const complete = createAntigravityArgumentCompletions({ catalog: deps.catalog });
  const topLevel = complete("")?.find(item => item.label === "shared-daemon");
  assert.ok(topLevel);
  assert.equal(topLevel.value, "shared-daemon ");
  assert.equal(topLevel.description, "Toggle shared ACP daemon for concurrent OMP sessions");
  assert.deepEqual(complete("shared-daemon ")?.map(item => item.value), ["shared-daemon on ", "shared-daemon off "]);

  await handler("shared-daemon on", ctx);
  assert.match(notices.at(-1)!, /^ACP shared daemon\n/);
  assert.match(notices.at(-1)!, /Configured:\s+on/);
  assert.match(notices.at(-1)!, /Effective:\s+on/);
  assert.match(notices.at(-1)!, /Local runtimes:\s+Closed/);
  assert.doesNotMatch(notices.at(-1)!, /OMP_ACP_SHARED_DAEMON/);

  env = { OMP_ACP_SHARED_DAEMON: "on" };
  await handler("shared-daemon off", ctx);
  assert.match(notices.at(-1)!, /Configured:\s+off/);
  assert.match(notices.at(-1)!, /Effective:\s+on/);
  assert.match(notices.at(-1)!, /OMP_ACP_SHARED_DAEMON/);
  assert.match(notices.at(-1)!, /Other OMP processes:.*until idle or logout/);

  const saved = fs.readFileSync(deps.configPath, "utf8");
  for (const args of ["shared-daemon", "shared-daemon yes", "shared-daemon on extra"]) {
    await assert.rejects(handler(args, ctx), { message: "Usage: /antigravity-acp shared-daemon on|off" });
    assert.equal(fs.readFileSync(deps.configPath, "utf8"), saved);
  }
  assert.deepEqual(applied, [true, false]);
  assert.equal(notices.length, 2);
});

test("the bare command and explicit status await followed permissions before leasing a runtime", async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "omp-follow-status-"));
  const previousGeminiHome = process.env.GEMINI_HOME;
  process.env.GEMINI_HOME = directory;
  t.after(() => {
    if (previousGeminiHome === undefined) delete process.env.GEMINI_HOME;
    else process.env.GEMINI_HOME = previousGeminiHome;
    fs.rmSync(directory, { recursive: true, force: true });
  });
  t.mock.method(keychain, "present", async () => false);
  t.mock.method(secretService, "present", async () => false);

  const deps = commandDeps(directory);
  const events: string[] = [];
  const notices: string[] = [];
  const ctx: OmpCommandContext = {
    sessionManager: { getSessionId: () => "status-session" },
    ui: { notify: message => { notices.push(message); } },
  };
  let permissionMode = "yolo";
  deps.getPermissionMode = () => permissionMode;
  deps.getPermissionPreference = () => "follow";
  deps.syncFollowedPermissions = async () => {
    events.push("sync started");
    await Promise.resolve();
    permissionMode = "default";
    events.push("sync finished");
  };
  deps.acquireRuntimeForSessionAsync = async sessionId => {
    assert.equal(sessionId, "status-session");
    events.push(`lease (${permissionMode})`);
    const wireMode = permissionMode;
    const value = {
      runtime: { snapshot: async () => ({ bindings: 0, permissionMode: wireMode, metrics: {}, processes: [] }) },
    } as RuntimeBundleView;
    return { value, release: () => { events.push("released"); } };
  };
  const handler = createAntigravityCommandHandler(deps);
  for (const args of ["", "status"]) {
    permissionMode = "yolo";
    events.length = 0;
    await handler(args, ctx);
    assert.deepEqual(events, ["sync started", "sync finished", "lease (default)", "released"]);
    assert.match(notices.at(-1)!, /Permission:\s+requested default \(follow OMP\) → wire default/);
  }

  events.length = 0;
  deps.syncFollowedPermissions = async () => { throw new Error("Unable to sync followed permissions"); };
  await assert.rejects(handler("status", ctx), /Unable to sync followed permissions/);
  assert.deepEqual(events, []);
});

test("config normalizes off/auto-edit synonyms, preserves sibling keys, and migrates relative PI_CODING_AGENT_DIR", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-config-synonyms-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "config.json");

  fs.writeFileSync(file, JSON.stringify({
    permissions: "auto-edit",
    runtimeUpdates: "off",
    runtimeSource: "cli",
    nativeTools: "search",
    sharedDaemon: true,
  }));
  assert.deepEqual(loadConfig(file), { permissions: "auto_edit", runtimeUpdates: "manual" });
  const adapter = loadAdapterConfig(file);
  assert.equal(adapter.permissions, "auto_edit");
  assert.equal(adapter.runtimeUpdates, "manual");
  assert.equal(adapter.runtimeSource, "cli");
  assert.equal(adapter.nativeTools, "search");
  assert.equal(adapter.sharedDaemon, true);

  savePermissionMode("yolo", file);
  saveRuntimeUpdateMode("notify", file);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    permissions: "yolo",
    runtimeUpdates: "notify",
    runtimeSource: "cli",
    nativeTools: "search",
    sharedDaemon: true,
  });

  fs.writeFileSync(file, "{bad");
  assert.throws(() => savePermissionMode("default", file), SyntaxError);
  assert.equal(fs.readFileSync(file, "utf8"), "{bad");
  assert.throws(() => saveRuntimeUpdateMode("manual", file), SyntaxError);
  assert.equal(fs.readFileSync(file, "utf8"), "{bad");

  const prevDir = process.env.PI_CODING_AGENT_DIR;
  try {
    process.env.PI_CODING_AGENT_DIR = path.join(".", "relative-agent-dir");
    assert.equal(path.isAbsolute(resolvePiAgentDir()), true);
    assert.equal(resolvePiAgentDir(), path.resolve(path.join(".", "relative-agent-dir")));
  } finally {
    if (prevDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevDir;
  }

  const target = path.join(root, "omp-profile", "config.json");
  const prevHome = process.env.HOME;
  const fakeHome = path.join(root, "fake-home");
  try {
    process.env.HOME = fakeHome;
    if (os.homedir() === fakeHome) {
      const legacy = resolveDefaultPiConfigPath();
      fs.mkdirSync(path.dirname(legacy), { recursive: true });
      fs.writeFileSync(legacy, JSON.stringify({ permissions: "default" }));
      migrateLegacyConfig(target);
      assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { permissions: "default" });
    }
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
  }
});

test("readOmpApprovalMode keeps quoted scalar values with apostrophes inside trailing comments", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-yaml-comment-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agent = path.join(root, "agent");
  fs.mkdirSync(agent);
  fs.writeFileSync(path.join(agent, "config.yml"), "tools:\n  approvalMode: 'yolo' # don't change\n");
  assert.equal(readOmpApprovalMode(agent, root, []), "yolo");
});

test("updateAdapterConfig shares config.json.lock with withConfigLock and refuses live contention", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-config-lock-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "config.json");
  withConfigLock(file, () => {
    assert.throws(() => updateAdapterConfig(file, { usageMode: "auto" }), /locked/i);
  });
  updateAdapterConfig(file, { usageMode: "auto" });
  assert.equal(loadAdapterConfig(file).usageMode, "auto");
});

test("legacyGeminiHomeFromEnv expands bare tilde GEMINI_HOME to HOME", () => {
  const home = path.join(os.tmpdir(), "omp-gemini-home-tilde");
  assert.equal(legacyGeminiHomeFromEnv({ HOME: home, GEMINI_HOME: "~" }), home);
});
