// The quota ACP session must spawn the same verified launch record as
// inference, never a fixture-only direct command. No real inference runs.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registerOmpAdapter } from "../extension/index.ts";
import { secretService, type OmpCommandContext } from "../extension/auth-sync.ts";
import { inspectRuntimeLaunchPlan, resolveLaunchTarget, type DirectCommand } from "../extension/runtime/launch.ts";
import type { TierConnection } from "../extension/runtime.mjs";

interface QuotaUsageProvider {
  fetchUsage: (params: { signal?: AbortSignal }, ctx?: object) => Promise<{ limits: Array<{ amount: { remainingFraction: number } }> } | null>;
}

interface CapturedConnection {
  launch?: DirectCommand;
  command?: string;
  args?: string[];
}

const quotaText = [
  "### Quota Limits",
  "- **Gemini Models**",
  "  - **weekly:** 96% remaining (resets Nov 14, 2026, 13:50 UTC)",
].join("\n");

function quotaConnection(captured: CapturedConnection[], options: ConstructorParameters<typeof TierConnection>[0]): TierConnection {
  const raw = options as unknown as Record<string, unknown>;
  captured.push({
    ...(typeof raw.launch === "object" && raw.launch !== null ? { launch: raw.launch as DirectCommand } : {}),
    ...(typeof raw.command === "string" ? { command: raw.command } : {}),
    ...(Array.isArray(raw.args) ? { args: raw.args as string[] } : {}),
  });
  const handlers = raw.handlers as { onUpdate?: (notification: unknown) => void } | undefined;
  let sessionId = "";
  const connection = {
    process: { alive: true, pid: 1, generation: 1, exited: new Promise(() => {}) },
    async initialize() { return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: {} } }; },
    async authenticate() { return undefined; },
    async newSession() {
      sessionId = "quota-fixture";
      return { sessionId, models: { currentModelId: "gemini-3.8-flash", availableModels: [{ modelId: "gemini-3.8-flash", name: "Gemini 3.8 Flash" }] } };
    },
    getSessionState() { return {}; },
    async setModel() { return undefined; },
    async waitForUsageCommand() { return true; },
    async promptWithoutUsageDeltas() {
      handlers?.onUpdate?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: quotaText } } });
      return { stopReason: "end_turn" };
    },
    async discardSession() { return undefined; },
    async close() { connection.process.alive = false; },
  };
  return connection as unknown as TierConnection;
}

test("quota ACP sessions use the verified launch record from the selected plan", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-quota-launch-"));
  const state = path.join(root, "state");
  const geminiHome = path.join(root, "gemini");
  const cli = path.join(root, "agy-fixture");
  await fs.mkdir(state, { recursive: true });
  await fs.writeFile(cli, "#!/bin/sh\nexit 0\n");
  await fs.chmod(cli, 0o755);
  const previous = {
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    GEMINI_HOME: process.env.GEMINI_HOME,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    secretPresent: secretService.present,
    secretRemove: secretService.remove,
  };
  process.env.AGY_ACP_BIN = cli;
  process.env.GEMINI_HOME = geminiHome;
  process.env.GEMINI_API_KEY = "offline-fixture";
  secretService.present = async () => false;
  secretService.remove = async () => undefined;
  const captured: CapturedConnection[] = [];
  const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  let provider: { usage?: QuotaUsageProvider } | undefined;
  try {
    await registerOmpAdapter({
      on: (name, handler) => { hooks.set(name, handler); },
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { provider = value as typeof provider; },
    }, state, (options: ConstructorParameters<typeof TierConnection>[0]) => quotaConnection(captured, options));

    const usage = provider?.usage;
    if (!usage) throw new Error("provider usage was not registered");
    const report = await usage.fetchUsage({});
    assert.ok(report && report.limits.length > 0, "the fixture quota reply must parse into a report");

    const plan = await inspectRuntimeLaunchPlan(state, { env: process.env });
    const expected = resolveLaunchTarget(plan);
    assert.equal(captured.length, 1, "exactly one quota ACP connection");
    assert.deepEqual(captured[0]?.launch, expected);
    assert.equal(captured[0]?.command, undefined, "quota must not use the fixture-only direct command");
    assert.equal(captured[0]?.args, undefined);
    assert.equal(expected.command, cli);
  } finally {
    if (previous.AGY_ACP_BIN === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previous.AGY_ACP_BIN;
    if (previous.GEMINI_HOME === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = previous.GEMINI_HOME;
    if (previous.GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous.GEMINI_API_KEY;
    secretService.present = previous.secretPresent;
    secretService.remove = previous.secretRemove;
    await hooks.get("session_shutdown")?.({}, {} as OmpCommandContext);
    await fs.rm(root, { recursive: true, force: true });
  }
});

// A CLI-only login lives in agy's default profile, while the quota probe runs
// agy against the isolated antigravity-acp profile. agy 1.6.4 resolves a
// top-level CLI login from HOME and ignores GEMINI_HOME, so the fixture agy
// reads `$HOME/.gemini/antigravity-cli/antigravity-oauth-token` and reports
// quota only when that home holds a token; without one it would start its
// interactive sign-in. The operator's own home holds a different account. An
// ADC login resolves under `CLOUDSDK_CONFIG`, or under the home's
// `.config/gcloud` when that variable is unset, and a leading `~` in
// `GOOGLE_APPLICATION_CREDENTIALS` expands against HOME. Each credential file
// names the quota it reports.
interface CliQuotaFixture { root: string; state: string; bin: string; geminiHome: string; home: string }

async function cliQuotaFixture(options: { loggedOut: boolean; adcOnly?: boolean }): Promise<CliQuotaFixture> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cli-quota-sync-"));
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const geminiHome = path.join(root, "gemini");
  const home = path.join(root, "home");
  const profileAcp = path.join(state, "profiles", "primary", "antigravity-acp");
  await fs.mkdir(state, { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  if (options.adcOnly) {
    for (const [file, quota] of [["gcloud", 55], ["custom-gcloud", 66]] as const) {
      await fs.mkdir(path.join(home, ".config", file), { recursive: true });
      await fs.writeFile(path.join(home, ".config", file, "application_default_credentials.json"), `{"quota": ${quota}}\n`);
    }
    await fs.writeFile(path.join(home, "gcp-adc.json"), '{"quota": 77}\n');
  } else {
    await fs.mkdir(path.join(geminiHome, "antigravity-cli"), { recursive: true });
    await fs.writeFile(path.join(geminiHome, "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({ auth_method: "consumer", token: { refresh_token: "cli-fixture-refresh" } }));
    await fs.mkdir(path.join(home, ".gemini", "antigravity-cli"), { recursive: true });
    await fs.writeFile(path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({ auth_method: "consumer", token: { refresh_token: "personal-fixture-refresh" } }));
  }
  if (options.loggedOut) {
    await fs.mkdir(path.join(geminiHome, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(geminiHome, "antigravity-acp", "logged-out"), "{}\n");
    await fs.mkdir(profileAcp, { recursive: true });
    await fs.writeFile(path.join(profileAcp, "logged-out"), "{}\n");
  }
  await fs.writeFile(path.join(bin, "agy"), [
    "#!/bin/sh",
    'if [ "$1" = acp ] && [ "$2" = --version ]; then echo "agy acp 1.6.0"; exit 0; fi',
    'token="$HOME/.gemini/antigravity-cli/antigravity-oauth-token"',
    'if grep -q cli-fixture-refresh "$token" 2>/dev/null; then',
    "  printf 'Gemini Models\\tWeekly Limit Remaining\\t40%%\\n'; exit 0",
    "fi",
    'if grep -q personal-fixture-refresh "$token" 2>/dev/null; then',
    "  printf 'Gemini Models\\tWeekly Limit Remaining\\t11%%\\n'; exit 0",
    "fi",
    `report() { printf 'Gemini Models\\tWeekly Limit Remaining\\t%s%%\\n' "$(grep -o '[0-9][0-9]*' "$1" | head -1)"; exit 0; }`,
    'gac="${GOOGLE_APPLICATION_CREDENTIALS:-}"',
    'case "$gac" in "~") gac="$HOME" ;; "~/"*) gac="$HOME/${gac#~/}" ;; esac',
    'if [ -n "$gac" ] && [ -f "$gac" ]; then report "$gac"; fi',
    'adc="${CLOUDSDK_CONFIG:-$HOME/.config/gcloud}/application_default_credentials.json"',
    'if [ -f "$adc" ]; then report "$adc"; fi',
    'echo "Authentication required." >&2; exit 1',
    "",
  ].join("\n"));
  await fs.chmod(path.join(bin, "agy"), 0o755);
  return { root, state, bin, geminiHome, home };
}

async function cliQuotaReport(fixture: CliQuotaFixture, env: NodeJS.ProcessEnv = {}) {
  const previous = {
    PATH: process.env.PATH,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    GEMINI_HOME: process.env.GEMINI_HOME,
    HOME: process.env.HOME,
    CLOUDSDK_CONFIG: process.env.CLOUDSDK_CONFIG,
    GOOGLE_APPLICATION_CREDENTIALS: process.env.GOOGLE_APPLICATION_CREDENTIALS,
    secretPresent: secretService.present,
  };
  process.env.PATH = `${fixture.bin}${path.delimiter}${process.env.PATH ?? ""}`;
  delete process.env.AGY_ACP_BIN;
  process.env.GEMINI_HOME = fixture.geminiHome;
  process.env.HOME = fixture.home;
  delete process.env.CLOUDSDK_CONFIG;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  Object.assign(process.env, env);
  secretService.present = async () => false;
  const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  let provider: { usage?: QuotaUsageProvider } | undefined;
  try {
    await registerOmpAdapter({
      on: (name, handler) => { hooks.set(name, handler); },
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { provider = value as typeof provider; },
    }, fixture.state);
    const usage = provider?.usage;
    if (!usage) throw new Error("provider usage was not registered");
    return await usage.fetchUsage({}, {});
  } finally {
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    if (previous.AGY_ACP_BIN === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previous.AGY_ACP_BIN;
    if (previous.GEMINI_HOME === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = previous.GEMINI_HOME;
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.CLOUDSDK_CONFIG === undefined) delete process.env.CLOUDSDK_CONFIG; else process.env.CLOUDSDK_CONFIG = previous.CLOUDSDK_CONFIG;
    if (previous.GOOGLE_APPLICATION_CREDENTIALS === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS; else process.env.GOOGLE_APPLICATION_CREDENTIALS = previous.GOOGLE_APPLICATION_CREDENTIALS;
    secretService.present = previous.secretPresent;
    await hooks.get("session_shutdown")?.({}, {} as OmpCommandContext);
  }
}

test("CLI quota syncs the CLI login into the isolated profile before probing", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: false });
  try {
    const report = await cliQuotaReport(fixture);
    assert.ok(report && report.limits.length > 0, "a CLI-only login must still produce a quota report");
    const expected = JSON.stringify({ auth_method: "consumer", token: { refresh_token: "cli-fixture-refresh" } });
    assert.equal(
      await fs.readFile(path.join(fixture.state, "profiles", "primary", "antigravity-acp", "antigravity-oauth-token"), "utf8"),
      expected,
    );
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("CLI quota reports the profile's account, not the personal CLI login", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: false });
  try {
    const report = await cliQuotaReport(fixture);
    assert.equal(report?.limits[0]?.amount.remainingFraction, 0.4, "quota must come from the profile's login");
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("CLI quota keeps gcloud ADC reachable for an ADC-only profile", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: false, adcOnly: true });
  try {
    const report = await cliQuotaReport(fixture);
    assert.equal(report?.limits[0]?.amount.remainingFraction, 0.55, "an ADC login must still produce a quota report");
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("CLI quota reports nothing for a logged-out profile even with gcloud ADC", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: true, adcOnly: true });
  try {
    assert.equal(await cliQuotaReport(fixture), null, "a logout must end the read before any credential is consulted");
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("CLI quota expands a tilde-relative ADC path against the real home", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: false, adcOnly: true });
  try {
    const report = await cliQuotaReport(fixture, { GOOGLE_APPLICATION_CREDENTIALS: "~/gcp-adc.json" });
    assert.equal(report?.limits[0]?.amount.remainingFraction, 0.77, "an explicit ADC path must resolve against the real home");
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("CLI quota keeps an explicit CLOUDSDK_CONFIG", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: false, adcOnly: true });
  try {
    const report = await cliQuotaReport(fixture, { CLOUDSDK_CONFIG: path.join(fixture.home, ".config", "custom-gcloud") });
    assert.equal(report?.limits[0]?.amount.remainingFraction, 0.66, "an explicit gcloud directory must win over the default");
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

test("CLI quota does not revive a login after an explicit logout", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: true });
  try {
    assert.equal(await cliQuotaReport(fixture), null, "a logged-out profile reports no quota");
    await assert.rejects(fs.access(path.join(fixture.state, "profiles", "primary", "antigravity-acp", "antigravity-oauth-token")));
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});
