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
// ADC login names a GCP project in the profile's `antigravity-acp/settings.json`
// and resolves gcloud credentials under `CLOUDSDK_CONFIG`, or under the home's
// `.config/gcloud` when that variable is unset; a leading `~` in
// `GOOGLE_APPLICATION_CREDENTIALS` expands against HOME.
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
    await fs.mkdir(path.join(geminiHome, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(geminiHome, "antigravity-acp", "settings.json"), '{"gcp":{"project":"fixture-project"}}\n');
    await fs.mkdir(path.join(home, ".config", "gcloud"), { recursive: true });
    await fs.writeFile(path.join(home, ".config", "gcloud", "application_default_credentials.json"), '{"quota": 55}\n');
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
    '[ -n "${AGY_QUOTA_MARKER:-}" ] && echo invoked >> "$AGY_QUOTA_MARKER"',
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
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    AGY_QUOTA_MARKER: process.env.AGY_QUOTA_MARKER,
    secretPresent: secretService.present,
  };
  process.env.PATH = `${fixture.bin}${path.delimiter}${process.env.PATH ?? ""}`;
  delete process.env.AGY_ACP_BIN;
  process.env.GEMINI_HOME = fixture.geminiHome;
  process.env.HOME = fixture.home;
  delete process.env.CLOUDSDK_CONFIG;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  delete process.env.GEMINI_API_KEY;
  delete process.env.AGY_QUOTA_MARKER;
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
    if (previous.GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous.GEMINI_API_KEY;
    if (previous.AGY_QUOTA_MARKER === undefined) delete process.env.AGY_QUOTA_MARKER; else process.env.AGY_QUOTA_MARKER = previous.AGY_QUOTA_MARKER;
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

test("CLI quota does not start the probe for a logged-out profile with an API key", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: true });
  const marker = path.join(fixture.root, "agy-invoked");
  try {
    assert.equal(await cliQuotaReport(fixture, { GEMINI_API_KEY: "offline-fixture", AGY_QUOTA_MARKER: marker }), null, "a logout must end the read before the API-key route");
    assert.equal(await fs.access(marker).then(() => true, () => false), false, "the probe must not start");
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

test("CLI quota does not revive a login after an explicit logout", { skip: process.platform === "win32" }, async () => {
  const fixture = await cliQuotaFixture({ loggedOut: true });
  try {
    assert.equal(await cliQuotaReport(fixture), null, "a logged-out profile reports no quota");
    await assert.rejects(fs.access(path.join(fixture.state, "profiles", "primary", "antigravity-acp", "antigravity-oauth-token")));
  } finally {
    await fs.rm(fixture.root, { recursive: true, force: true });
  }
});

async function withCliQuotaAdapter(
  options: { state: string; bin: string; geminiHome: string },
  run: (usage: QuotaUsageProvider) => Promise<void>,
): Promise<void> {
  const previous = {
    PATH: process.env.PATH,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    GEMINI_HOME: process.env.GEMINI_HOME,
    GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    secretPresent: secretService.present,
  };
  process.env.PATH = `${options.bin}${path.delimiter}${process.env.PATH ?? ""}`;
  delete process.env.AGY_ACP_BIN;
  delete process.env.GEMINI_API_KEY;
  process.env.GEMINI_HOME = options.geminiHome;
  secretService.present = async () => false;
  const hooks = new Map<string, (event: unknown, ctx: OmpCommandContext) => unknown>();
  let provider: { usage?: QuotaUsageProvider } | undefined;
  try {
    await registerOmpAdapter({
      on: (name, handler) => { hooks.set(name, handler); },
      registerTool() {},
      registerCommand() {},
      registerProvider: (_name, value) => { provider = value as typeof provider; },
    }, options.state);
    const usage = provider?.usage;
    if (!usage) throw new Error("provider usage was not registered");
    await run(usage);
  } finally {
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    if (previous.AGY_ACP_BIN === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previous.AGY_ACP_BIN;
    if (previous.GEMINI_HOME === undefined) delete process.env.GEMINI_HOME; else process.env.GEMINI_HOME = previous.GEMINI_HOME;
    if (previous.GEMINI_API_KEY === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = previous.GEMINI_API_KEY;
    secretService.present = previous.secretPresent;
    await hooks.get("session_shutdown")?.({}, {} as OmpCommandContext);
  }
}

test("CLI quota probes with the isolated credential environment required by agy 1.6+", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cli-quota-isolated-env-"));
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const geminiHome = path.join(root, "gemini");
  const profileHome = path.join(state, "profiles", "primary");
  const envFile = path.join(root, "env.txt");
  const cliToken = JSON.stringify({ auth_method: "consumer", token: { refresh_token: "cli-fixture-refresh" } });
  await fs.mkdir(path.join(profileHome, ".gemini", "antigravity-acp"), { recursive: true });
  await fs.mkdir(path.join(profileHome, "antigravity-acp"), { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(geminiHome, { recursive: true });
  await fs.writeFile(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), cliToken);
  await fs.writeFile(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), cliToken);
  await fs.writeFile(path.join(bin, "agy"), [
    "#!/bin/sh",
    'if [ "$1" = acp ] && [ "$2" = --version ]; then echo "agy acp 1.6.3"; exit 0; fi',
    `printf '%s\\n%s\\n%s\\n%s\\n%s\\n' "\${HOME:-}" "\${USERPROFILE:-}" "\${GEMINI_HOME:-}" "\${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-}" "\${AGY_ACP_FORCE_FILE_STORAGE:-}" > '${envFile}'`,
    'if [ "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-}" = "1" ] && [ -f "$HOME/.gemini/antigravity-acp/antigravity-oauth-token" ]; then',
    "  printf 'Gemini Models\\tWeekly Limit Remaining\\t55%%\\n'; exit 0",
    "fi",
    'echo "Authentication required. Please visit the URL to log in:" >&2; exit 1',
    "",
  ].join("\n"));
  await fs.chmod(path.join(bin, "agy"), 0o755);
  try {
    await withCliQuotaAdapter({ state, bin, geminiHome }, async (usage) => {
      const report = await usage.fetchUsage({}, {});
      assert.ok(report && report.limits.length > 0, "agy 1.6+ style probe must succeed with isolated HOME and file storage env");
      const [home, userProfile, gemHome, cliForce, acpForce] = (await fs.readFile(envFile, "utf8")).replace(/\n$/, "").split("\n");
      assert.equal(home, profileHome, "HOME must be pinned to the isolated profile");
      assert.equal(userProfile, profileHome, "USERPROFILE must be pinned to the isolated profile");
      assert.equal(gemHome, profileHome, "GEMINI_HOME must be pinned to the isolated profile");
      assert.equal(cliForce, "1", "AGY_CLI_FORCE_FILE_TOKEN_STORAGE must be 1");
      assert.equal(acpForce, "1", "AGY_ACP_FORCE_FILE_STORAGE must be 1");
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("CLI quota does not spawn agy when the isolated profile has no CLI-usable credentials", { skip: process.platform === "win32" }, async () => {
  const cases: Array<{ name: string; setup: (profileHome: string) => Promise<void> }> = [
    { name: "empty unauthenticated profile", setup: async () => {} },
    {
      name: "logged-out profile",
      setup: async (profileHome) => {
        await fs.mkdir(path.join(profileHome, "antigravity-acp"), { recursive: true });
        await fs.writeFile(path.join(profileHome, "antigravity-acp", "logged-out"), "{}\n");
      },
    },
    {
      name: "legacy acp_token.json-only profile",
      setup: async (profileHome) => {
        await fs.mkdir(path.join(profileHome, "antigravity-acp"), { recursive: true });
        await fs.writeFile(
          path.join(profileHome, "antigravity-acp", "acp_token.json"),
          JSON.stringify({ refresh_token: "legacy-only-refresh" }),
        );
      },
    },
  ];
  for (const subcase of cases) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cli-quota-unready-"));
    const state = path.join(root, "state");
    const bin = path.join(root, "bin");
    const geminiHome = path.join(root, "gemini");
    const profileHome = path.join(state, "profiles", "primary");
    const markerFile = path.join(root, "invoked");
    await fs.mkdir(profileHome, { recursive: true });
    await fs.mkdir(bin, { recursive: true });
    await fs.mkdir(geminiHome, { recursive: true });
    await subcase.setup(profileHome);
    await fs.writeFile(path.join(bin, "agy"), [
      "#!/bin/sh",
      'if [ "$1" = acp ] && [ "$2" = --version ]; then echo "agy acp 1.6.3"; exit 0; fi',
      `touch '${markerFile}'`,
      'echo "Authentication required. Please visit the URL to log in:" >&2; exit 1',
      "",
    ].join("\n"));
    await fs.chmod(path.join(bin, "agy"), 0o755);
    try {
      await withCliQuotaAdapter({ state, bin, geminiHome }, async (usage) => {
        assert.equal(await usage.fetchUsage({}, {}), null, `${subcase.name}: expected null quota report`);
        await assert.rejects(fs.access(markerFile), `${subcase.name}: agy must not be spawned without CLI-usable credentials`);
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  }
});

test("CLI quota mirrors antigravity-acp/antigravity-oauth-token into .gemini/antigravity-acp when CLI store is absent", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cli-quota-mirror-"));
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const geminiHome = path.join(root, "gemini");
  const profileHome = path.join(state, "profiles", "primary");
  const cliToken = JSON.stringify({ auth_method: "consumer", token: { refresh_token: "legacy-acp-mirrored-refresh" } });
  await fs.mkdir(path.join(profileHome, "antigravity-acp"), { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(geminiHome, { recursive: true });
  await fs.writeFile(path.join(profileHome, "antigravity-acp", "antigravity-oauth-token"), cliToken);
  await fs.writeFile(path.join(bin, "agy"), [
    "#!/bin/sh",
    'if [ "$1" = acp ] && [ "$2" = --version ]; then echo "agy acp 1.6.3"; exit 0; fi',
    'if [ "${AGY_CLI_FORCE_FILE_TOKEN_STORAGE:-}" = "1" ] && [ -f "$HOME/.gemini/antigravity-acp/antigravity-oauth-token" ]; then',
    "  printf 'Gemini Models\\tWeekly Limit Remaining\\t72%%\\n'; exit 0",
    "fi",
    'echo "Authentication required. Please visit the URL to log in:" >&2; exit 1',
    "",
  ].join("\n"));
  await fs.chmod(path.join(bin, "agy"), 0o755);
  try {
    await withCliQuotaAdapter({ state, bin, geminiHome }, async (usage) => {
      const report = await usage.fetchUsage({}, {});
      assert.ok(report && report.limits.length > 0, "mirrored legacy ACP token must satisfy agy 1.6+ quota probe");
      assert.equal(
        await fs.readFile(path.join(profileHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"),
        cliToken,
      );
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("quotaProbeEnv and inspectAntigravityCliQuotaAuth model isolated CLI quota auth", async () => {
  const accountEnvMod = await import("../extension/account-env.ts") as {
    quotaProbeEnv?: (
      home: string,
      baseEnv?: NodeJS.ProcessEnv,
      options?: { preserveGcpAdc?: boolean; platform?: NodeJS.Platform },
    ) => NodeJS.ProcessEnv;
  };
  const runtimeMod = await import("../extension/runtime.mjs") as {
    inspectAntigravityCliQuotaAuth?: (
      home: string,
      env?: NodeJS.ProcessEnv,
    ) => "api-key-env" | "cli-oauth" | "gcp-adc" | "none";
  };
  assert.equal(typeof accountEnvMod.quotaProbeEnv, "function", "quotaProbeEnv must be exported from extension/account-env.ts");
  assert.equal(typeof runtimeMod.inspectAntigravityCliQuotaAuth, "function", "inspectAntigravityCliQuotaAuth must be exported from extension/runtime.mjs");
  const quotaProbeEnv = accountEnvMod.quotaProbeEnv!;
  const inspectAntigravityCliQuotaAuth = runtimeMod.inspectAntigravityCliQuotaAuth!;

  const profileHome = path.join(os.tmpdir(), "omp-profile-env-unit");
  const realHome = path.join(os.tmpdir(), "omp-real-home-unit");
  const baseEnv: NodeJS.ProcessEnv = { HOME: realHome, PATH: "/usr/bin" };

  const isolated = quotaProbeEnv(profileHome, baseEnv);
  assert.equal(isolated.HOME, profileHome);
  assert.equal(isolated.USERPROFILE, profileHome);
  assert.equal(isolated.GEMINI_HOME, profileHome);
  assert.equal(isolated.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.equal(isolated.AGY_ACP_FORCE_FILE_STORAGE, "1");
  assert.equal(isolated.CLOUDSDK_CONFIG, undefined, "default isolated env must not invent CLOUDSDK_CONFIG");

  const withDefaultGcloud = quotaProbeEnv(profileHome, baseEnv, { preserveGcpAdc: true, platform: "darwin" });
  assert.equal(withDefaultGcloud.CLOUDSDK_CONFIG, path.join(realHome, ".config", "gcloud"));

  const explicitGcloud = path.join(os.tmpdir(), "omp-custom-gcloud");
  const withExplicitGcloud = quotaProbeEnv(
    profileHome,
    { ...baseEnv, CLOUDSDK_CONFIG: explicitGcloud },
    { preserveGcpAdc: true, platform: "darwin" },
  );
  assert.equal(withExplicitGcloud.CLOUDSDK_CONFIG, explicitGcloud);

  const withAdcPath = quotaProbeEnv(
    profileHome,
    { ...baseEnv, GOOGLE_APPLICATION_CREDENTIALS: "~/keys/adc.json" },
    { preserveGcpAdc: true, platform: "darwin" },
  );
  assert.equal(withAdcPath.GOOGLE_APPLICATION_CREDENTIALS, path.join(realHome, "keys", "adc.json"));

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cli-quota-auth-unit-"));
  const validCliToken = JSON.stringify({ auth_method: "consumer", token: { refresh_token: "refresh-token" } });
  const adcHome = path.join(root, "real-home");
  const adcDir = path.join(adcHome, ".config", "gcloud");
  await fs.mkdir(adcDir, { recursive: true });
  await fs.writeFile(path.join(adcDir, "application_default_credentials.json"), "{}");
  try {
    const empty = path.join(root, "empty");
    await fs.mkdir(empty, { recursive: true });
    assert.equal(inspectAntigravityCliQuotaAuth(empty, { HOME: adcHome }), "none");
    assert.equal(inspectAntigravityCliQuotaAuth(empty, { HOME: adcHome, GEMINI_API_KEY: "valid-key" }), "api-key-env");

    const homeAcp = path.join(root, "home-acp");
    await fs.mkdir(path.join(homeAcp, ".gemini", "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(homeAcp, ".gemini", "antigravity-acp", "antigravity-oauth-token"), validCliToken);
    assert.equal(inspectAntigravityCliQuotaAuth(homeAcp, { HOME: adcHome }), "cli-oauth");

    const legacyAcp = path.join(root, "legacy-acp");
    await fs.mkdir(path.join(legacyAcp, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(legacyAcp, "antigravity-acp", "antigravity-oauth-token"), validCliToken);
    assert.equal(inspectAntigravityCliQuotaAuth(legacyAcp, { HOME: adcHome }), "cli-oauth");

    const both = path.join(root, "both");
    await fs.mkdir(path.join(both, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(both, "antigravity-acp", "acp_token.json"), JSON.stringify({ refresh_token: "legacy" }));
    await fs.writeFile(path.join(both, "antigravity-acp", "antigravity-oauth-token"), validCliToken);
    assert.equal(inspectAntigravityCliQuotaAuth(both, { HOME: adcHome }), "cli-oauth");

    const acpOnly = path.join(root, "acp-only");
    await fs.mkdir(path.join(acpOnly, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(acpOnly, "antigravity-acp", "acp_token.json"), JSON.stringify({ refresh_token: "legacy" }));
    assert.equal(inspectAntigravityCliQuotaAuth(acpOnly, { HOME: adcHome }), "none");

    const loggedOut = path.join(root, "logged-out");
    await fs.mkdir(path.join(loggedOut, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(loggedOut, "antigravity-acp", "logged-out"), "{}\n");
    assert.equal(inspectAntigravityCliQuotaAuth(loggedOut, { HOME: adcHome }), "none");
    assert.equal(inspectAntigravityCliQuotaAuth(loggedOut, { HOME: adcHome, GEMINI_API_KEY: "valid-key" }), "none", "a logout ends the read before the API-key route");

    const corruptToken = path.join(root, "corrupt-token");
    await fs.mkdir(path.join(corruptToken, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(corruptToken, "antigravity-acp", "antigravity-oauth-token"), "{not-json");
    assert.equal(inspectAntigravityCliQuotaAuth(corruptToken, { HOME: adcHome }), "none");

    const gcpAdc = path.join(root, "gcp-adc");
    await fs.mkdir(path.join(gcpAdc, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(gcpAdc, "antigravity-acp", "settings.json"), JSON.stringify({ gcp: { project: "my-proj" } }));
    assert.equal(inspectAntigravityCliQuotaAuth(gcpAdc, { HOME: adcHome }), "gcp-adc");

    const gcpLoggedOut = path.join(root, "gcp-logged-out");
    await fs.mkdir(path.join(gcpLoggedOut, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(gcpLoggedOut, "antigravity-acp", "settings.json"), JSON.stringify({ gcp: { project: "my-proj" } }));
    await fs.writeFile(path.join(gcpLoggedOut, "antigravity-acp", "logged-out"), "{}\n");
    assert.equal(inspectAntigravityCliQuotaAuth(gcpLoggedOut, { HOME: adcHome }), "none");

    const gcpCorrupt = path.join(root, "gcp-corrupt");
    await fs.mkdir(path.join(gcpCorrupt, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(gcpCorrupt, "antigravity-acp", "settings.json"), "{not-json");
    assert.equal(inspectAntigravityCliQuotaAuth(gcpCorrupt, { HOME: adcHome }), "none");

    const crossLoggedOut = path.join(root, "cross-logged-out");
    await fs.mkdir(path.join(crossLoggedOut, "antigravity-acp"), { recursive: true });
    await fs.mkdir(path.join(crossLoggedOut, ".gemini", "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(crossLoggedOut, "antigravity-acp", "logged-out"), "{}\n");
    await fs.writeFile(path.join(crossLoggedOut, ".gemini", "antigravity-acp", "antigravity-oauth-token"), validCliToken);
    assert.equal(inspectAntigravityCliQuotaAuth(crossLoggedOut, { HOME: adcHome }), "none");

    const corruptSettingsWithEnvProject = path.join(root, "corrupt-settings-env-project");
    await fs.mkdir(path.join(corruptSettingsWithEnvProject, ".gemini", "antigravity-acp"), { recursive: true });
    await fs.mkdir(path.join(corruptSettingsWithEnvProject, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(corruptSettingsWithEnvProject, ".gemini", "antigravity-acp", "settings.json"), "{not-json");
    assert.equal(
      inspectAntigravityCliQuotaAuth(corruptSettingsWithEnvProject, { HOME: adcHome, GOOGLE_CLOUD_PROJECT: "env-proj" }),
      "none",
    );

    const corruptTokenWithEnvProject = path.join(root, "corrupt-token-env-project");
    await fs.mkdir(path.join(corruptTokenWithEnvProject, ".gemini", "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(corruptTokenWithEnvProject, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "{not-json");
    assert.equal(
      inspectAntigravityCliQuotaAuth(corruptTokenWithEnvProject, { HOME: adcHome, GOOGLE_CLOUD_PROJECT: "env-proj" }),
      "none",
    );

    const corruptOneValidOther = path.join(root, "corrupt-one-valid-other");
    await fs.mkdir(path.join(corruptOneValidOther, ".gemini", "antigravity-acp"), { recursive: true });
    await fs.mkdir(path.join(corruptOneValidOther, "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(corruptOneValidOther, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "{not-json");
    await fs.writeFile(path.join(corruptOneValidOther, "antigravity-acp", "antigravity-oauth-token"), validCliToken);
    assert.equal(inspectAntigravityCliQuotaAuth(corruptOneValidOther, { HOME: adcHome }), "cli-oauth");
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("quotaProbeEnv resolves relative paths, expands tilde, strips blank ADC, and keeps win32 fallback without APPDATA", async () => {
  const { quotaProbeEnv } = await import("../extension/account-env.ts");
  const profileHome = path.join(os.tmpdir(), "omp-profile-env-edges");
  const realHome = path.join(os.tmpdir(), "omp-real-home-edges");

  const relAdc = quotaProbeEnv(
    profileHome,
    { HOME: realHome, GOOGLE_APPLICATION_CREDENTIALS: "keys/service-account.json" },
    { preserveGcpAdc: true, platform: "darwin" },
  );
  assert.equal(relAdc.GOOGLE_APPLICATION_CREDENTIALS, path.resolve("keys/service-account.json"));

  const relGcloud = quotaProbeEnv(
    profileHome,
    { HOME: realHome, CLOUDSDK_CONFIG: "custom/gcloud" },
    { preserveGcpAdc: true, platform: "darwin" },
  );
  assert.equal(relGcloud.CLOUDSDK_CONFIG, path.resolve("custom/gcloud"));

  const tildeGcloud = quotaProbeEnv(
    profileHome,
    { HOME: realHome, CLOUDSDK_CONFIG: "~/.my-gcloud" },
    { preserveGcpAdc: true, platform: "darwin" },
  );
  assert.equal(tildeGcloud.CLOUDSDK_CONFIG, path.join(realHome, ".my-gcloud"));

  const blankAdc = quotaProbeEnv(
    profileHome,
    { HOME: realHome, GOOGLE_APPLICATION_CREDENTIALS: "   " },
    { preserveGcpAdc: true, platform: "darwin" },
  );
  assert.equal("GOOGLE_APPLICATION_CREDENTIALS" in blankAdc, false);
  assert.equal(blankAdc.CLOUDSDK_CONFIG, path.join(realHome, ".config", "gcloud"));

  const winNoAppData = quotaProbeEnv(
    profileHome,
    { HOME: realHome },
    { preserveGcpAdc: true, platform: "win32" },
  );
  assert.equal(winNoAppData.CLOUDSDK_CONFIG, path.join(realHome, ".config", "gcloud"));

  const winWithAppData = quotaProbeEnv(
    profileHome,
    { HOME: realHome, APPDATA: "C:\\Users\\Test\\AppData\\Roaming", CLOUDSDK_CONFIG: "   " },
    { preserveGcpAdc: true, platform: "win32" },
  );
  assert.equal("CLOUDSDK_CONFIG" in winWithAppData, false);
});

test("syncAntigravityAccountCliToken preserves newer refreshed ACP tokens, guards against corrupt tokens, and preserves source mtime", async () => {
  const { syncAntigravityAccountCliToken } = await import("../extension/runtime.mjs") as {
    syncAntigravityAccountCliToken: (home: string, options?: { respectLogoutMarker?: boolean }) => boolean;
  };
  const olderCliToken = JSON.stringify({ token: { refresh_token: "cli-old" } });
  const newerRefreshedToken = JSON.stringify({ token: { refresh_token: "server-new" } });
  const corruptBytes = "{truncated";
  const tOld = new Date("2026-01-01T00:00:00.000Z");
  const tNew = new Date("2026-01-02T00:00:00.000Z");
  const tFuture = new Date(Date.now() + 3_600_000);
  tFuture.setMilliseconds(0);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-sync-token-regressions-"));
  try {
    // Direction 1: CLI older, legacy antigravity-acp newer, .gemini/antigravity-acp missing.
    const dir1 = path.join(root, "dir1");
    await fs.mkdir(path.join(dir1, ".gemini", "antigravity-cli"), { recursive: true });
    await fs.mkdir(path.join(dir1, "antigravity-acp"), { recursive: true });
    const cli1 = path.join(dir1, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const legacy1 = path.join(dir1, "antigravity-acp", "antigravity-oauth-token");
    const home1 = path.join(dir1, ".gemini", "antigravity-acp", "antigravity-oauth-token");
    await fs.writeFile(cli1, olderCliToken);
    await fs.utimes(cli1, tOld, tOld);
    await fs.writeFile(legacy1, newerRefreshedToken);
    await fs.utimes(legacy1, tNew, tNew);
    syncAntigravityAccountCliToken(dir1);
    assert.equal(await fs.readFile(legacy1, "utf8"), newerRefreshedToken);
    assert.equal(await fs.readFile(home1, "utf8"), newerRefreshedToken);

    // Direction 2: CLI older, .gemini/antigravity-acp newer, antigravity-acp missing.
    const dir2 = path.join(root, "dir2");
    await fs.mkdir(path.join(dir2, ".gemini", "antigravity-cli"), { recursive: true });
    await fs.mkdir(path.join(dir2, ".gemini", "antigravity-acp"), { recursive: true });
    const cli2 = path.join(dir2, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    const legacy2 = path.join(dir2, "antigravity-acp", "antigravity-oauth-token");
    const home2 = path.join(dir2, ".gemini", "antigravity-acp", "antigravity-oauth-token");
    await fs.writeFile(cli2, olderCliToken);
    await fs.utimes(cli2, tOld, tOld);
    await fs.writeFile(home2, newerRefreshedToken);
    await fs.utimes(home2, tNew, tNew);
    syncAntigravityAccountCliToken(dir2);
    assert.equal(await fs.readFile(legacy2, "utf8"), newerRefreshedToken);
    assert.equal(await fs.readFile(home2, "utf8"), newerRefreshedToken);

    // Corrupt newer token must never overwrite a valid older token.
    const dir3 = path.join(root, "dir3");
    await fs.mkdir(path.join(dir3, "antigravity-acp"), { recursive: true });
    await fs.mkdir(path.join(dir3, ".gemini", "antigravity-acp"), { recursive: true });
    const legacy3 = path.join(dir3, "antigravity-acp", "antigravity-oauth-token");
    const home3 = path.join(dir3, ".gemini", "antigravity-acp", "antigravity-oauth-token");
    await fs.writeFile(legacy3, newerRefreshedToken);
    await fs.utimes(legacy3, tOld, tOld);
    await fs.writeFile(home3, corruptBytes);
    await fs.utimes(home3, tNew, tNew);
    assert.equal(syncAntigravityAccountCliToken(dir3), false);
    assert.equal(await fs.readFile(legacy3, "utf8"), newerRefreshedToken);
    assert.equal(await fs.readFile(home3, "utf8"), newerRefreshedToken);

    // Mtime tie: valid side repairs corrupt side.
    const dir4 = path.join(root, "dir4");
    await fs.mkdir(path.join(dir4, "antigravity-acp"), { recursive: true });
    await fs.mkdir(path.join(dir4, ".gemini", "antigravity-acp"), { recursive: true });
    const legacy4 = path.join(dir4, "antigravity-acp", "antigravity-oauth-token");
    const home4 = path.join(dir4, ".gemini", "antigravity-acp", "antigravity-oauth-token");
    await fs.writeFile(legacy4, corruptBytes);
    await fs.utimes(legacy4, tNew, tNew);
    await fs.writeFile(home4, newerRefreshedToken);
    await fs.utimes(home4, tNew, tNew);
    assert.equal(syncAntigravityAccountCliToken(dir4), false);
    assert.equal(await fs.readFile(legacy4, "utf8"), newerRefreshedToken);
    assert.equal(await fs.readFile(home4, "utf8"), newerRefreshedToken);

    // Future CLI source mtime is preserved so the second call returns false.
    const dir5 = path.join(root, "dir5");
    await fs.mkdir(path.join(dir5, ".gemini", "antigravity-cli"), { recursive: true });
    const cli5 = path.join(dir5, ".gemini", "antigravity-cli", "antigravity-oauth-token");
    await fs.writeFile(cli5, newerRefreshedToken);
    await fs.utimes(cli5, tFuture, tFuture);
    assert.equal(syncAntigravityAccountCliToken(dir5), true);
    assert.equal(syncAntigravityAccountCliToken(dir5), false);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("gcp-adc CLI quota probe mirrors legacy antigravity-acp/settings.json into .gemini/antigravity-acp", { skip: process.platform === "win32" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cli-quota-gcp-mirror-"));
  const state = path.join(root, "state");
  const bin = path.join(root, "bin");
  const geminiHome = path.join(root, "gemini");
  const realHome = path.join(root, "real-home");
  const profileHome = path.join(state, "profiles", "primary");
  const settingsJson = JSON.stringify({ gcp: { project: "mirror-proj" } });
  const previousHome = process.env.HOME;
  const previousCloudSdk = process.env.CLOUDSDK_CONFIG;
  const previousAdc = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  await fs.mkdir(path.join(profileHome, "antigravity-acp"), { recursive: true });
  await fs.mkdir(path.join(realHome, ".config", "gcloud"), { recursive: true });
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(geminiHome, { recursive: true });
  await fs.writeFile(path.join(realHome, ".config", "gcloud", "application_default_credentials.json"), "{}");
  await fs.writeFile(path.join(profileHome, "antigravity-acp", "settings.json"), settingsJson);
  await fs.writeFile(path.join(bin, "agy"), [
    "#!/bin/sh",
    'if [ "$1" = acp ] && [ "$2" = --version ]; then echo "agy acp 1.6.3"; exit 0; fi',
    'if [ -f "$HOME/.gemini/antigravity-acp/settings.json" ]; then',
    "  printf 'Gemini Models\\tWeekly Limit Remaining\\t65%%\\n'; exit 0",
    "fi",
    'echo "missing settings.json" >&2; exit 1',
    "",
  ].join("\n"));
  await fs.chmod(path.join(bin, "agy"), 0o755);
  process.env.HOME = realHome;
  delete process.env.CLOUDSDK_CONFIG;
  delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
  try {
    await withCliQuotaAdapter({ state, bin, geminiHome }, async (usage) => {
      const report = await usage.fetchUsage({}, {});
      assert.ok(report && report.limits.length > 0, "gcp-adc quota probe must succeed after mirroring settings.json");
      assert.equal(
        await fs.readFile(path.join(profileHome, ".gemini", "antigravity-acp", "settings.json"), "utf8"),
        settingsJson,
      );
    });
  } finally {
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    if (previousCloudSdk === undefined) delete process.env.CLOUDSDK_CONFIG; else process.env.CLOUDSDK_CONFIG = previousCloudSdk;
    if (previousAdc === undefined) delete process.env.GOOGLE_APPLICATION_CREDENTIALS; else process.env.GOOGLE_APPLICATION_CREDENTIALS = previousAdc;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("inspectAccountEmail reads email from .gemini/antigravity-acp/antigravity-oauth-token", async () => {
  const { inspectAccountEmail } = await import("../extension/runtime/acp/antigravity.ts");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-inspect-email-"));
  const b64url = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const email = "gemini-tree@example.com";
  const token = JSON.stringify({
    id_token: `${b64url({ alg: "RS256" })}.${b64url({ email })}.sig`,
    token: { refresh_token: "refresh" },
  });
  try {
    await fs.mkdir(path.join(root, ".gemini", "antigravity-acp"), { recursive: true });
    await fs.writeFile(path.join(root, ".gemini", "antigravity-acp", "antigravity-oauth-token"), token);
    assert.equal(inspectAccountEmail(root), email);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
