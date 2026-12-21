import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ANTIGRAVITY_LOGOUT_MARKER,
  clearAntigravityCredentials,
  clearAntigravityLogoutMarker,
  inspectAntigravityAuth,
  markAntigravityLoggedOut,
  resolveAntigravityAcpDirectory,
  resolveAntigravityCliTokenPath,
} from "../extension/runtime/acp/antigravity.ts";
import { MANAGED_AUTH_MARKER } from "../extension/runtime/constants.ts";

async function fixture(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "omp-antigravity-auth-"));
}

// The agy CLI's file token store: the refresh token is nested under `token`,
// and the non-secret account email sits at the top level.
const cliTokenJson = (refreshToken: string | undefined, email = "cli@example.com"): string => JSON.stringify({
  auth_method: "consumer",
  id_token_email: email,
  token: {
    access_token: "synthetic-access",
    expires_in: 3599,
    expiry: "2026-12-08T00:00:00Z",
    ...(refreshToken === undefined ? {} : { refresh_token: refreshToken }),
    token_type: "Bearer",
  },
});

test("a corrupt settings file no longer hides an environment API key", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "settings.json"), "{corrupt");
    const health = inspectAntigravityAuth(directory, { GEMINI_API_KEY: "synthetic-key" });
    assert.equal(health.status, "api-key-env");
    assert.equal(health.authType, "gemini-api-key");
    assert.equal(health.settingsFile, true);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("a corrupt settings file no longer hides a refreshable token", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "settings.json"), "{corrupt");
    await fs.writeFile(path.join(directory, "acp_token.json"), JSON.stringify({ refresh_token: "synthetic" }));
    const health = inspectAntigravityAuth(directory, {});
    assert.equal(health.status, "oauth-refreshable");
    assert.equal(health.authType, "oauth-personal");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("logout removes auth without deleting unrelated settings", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ auth: { type: "oauth" }, keep: true }));
    await fs.writeFile(path.join(directory, "acp_token.json"), JSON.stringify({ refresh_token: "synthetic" }));
    clearAntigravityCredentials(directory);
    await assert.rejects(fs.access(path.join(directory, "acp_token.json")));
    const settings = JSON.parse(await fs.readFile(path.join(directory, "settings.json"), "utf8"));
    assert.deepEqual(settings, { keep: true });
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("a corrupt settings file survives logout instead of being deleted", async () => {
  const directory = await fixture();
  try {
    const settings = path.join(directory, "settings.json");
    await fs.writeFile(settings, "{corrupt");
    clearAntigravityCredentials(directory);
    assert.equal(await fs.readFile(settings, "utf8"), "{corrupt");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

// The marker is written first, so a logout that cannot record it leaves the
// stored credentials untouched instead of half-clearing them.
test("a logout that cannot record its marker changes nothing", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const directory = await fixture();
  try {
    const settings = path.join(directory, "settings.json");
    const token = path.join(directory, "acp_token.json");
    const original = JSON.stringify({ auth: { type: "oauth" }, keep: true });
    await fs.writeFile(settings, original);
    await fs.writeFile(token, JSON.stringify({ refresh_token: "synthetic" }));
    await fs.chmod(directory, 0o500);
    try {
      assert.throws(() => clearAntigravityCredentials(directory));
    } finally {
      await fs.chmod(directory, 0o700);
    }
    assert.equal(await fs.readFile(settings, "utf8"), original);
    assert.equal(JSON.parse(await fs.readFile(token, "utf8")).refresh_token, "synthetic");
    await assert.rejects(fs.access(path.join(directory, ANTIGRAVITY_LOGOUT_MARKER)));
  } finally {
    await fs.chmod(directory, 0o700).catch(() => undefined);
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("logout records a durable marker and drops the copied CLI token", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "antigravity-oauth-token"), "cli-copy");
    await fs.writeFile(path.join(directory, "acp_token.json"), JSON.stringify({ refresh_token: "synthetic" }));
    clearAntigravityCredentials(directory);
    await assert.rejects(fs.access(path.join(directory, "antigravity-oauth-token")));
    const marker = JSON.parse(await fs.readFile(path.join(directory, ANTIGRAVITY_LOGOUT_MARKER), "utf8"));
    assert.equal(typeof marker.loggedOutAt, "string");
    const health = inspectAntigravityAuth(directory, {});
    assert.equal(health.status, "missing");
    assert.equal(health.tokenFile, false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("the logout marker masks a stale settings auth choice but not a real token", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ auth: { type: "oauth" }, keep: true }));
    markAntigravityLoggedOut(directory);
    const loggedOut = inspectAntigravityAuth(directory, {});
    assert.equal(loggedOut.status, "missing");
    assert.equal(loggedOut.settingsFile, true);
    await fs.writeFile(path.join(directory, "acp_token.json"), JSON.stringify({ refresh_token: "synthetic" }));
    assert.equal(inspectAntigravityAuth(directory, {}).status, "oauth-refreshable");
    clearAntigravityLogoutMarker(directory);
    await assert.rejects(fs.access(path.join(directory, ANTIGRAVITY_LOGOUT_MARKER)));
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("the agy CLI file token is a refreshable login when acp_token.json is absent", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "antigravity-oauth-token"), cliTokenJson("synthetic-cli-refresh"));
    const health = inspectAntigravityAuth(directory, {});
    assert.equal(health.status, "oauth-refreshable");
    assert.equal(health.authType, "oauth-personal");
    assert.equal(health.tokenFile, false);
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("a CLI file token without a refresh token is corrupt, not a login", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "antigravity-oauth-token"), cliTokenJson(undefined));
    assert.equal(inspectAntigravityAuth(directory, {}).status, "corrupt");
    await fs.writeFile(path.join(directory, "antigravity-oauth-token"), "{not-json");
    assert.equal(inspectAntigravityAuth(directory, {}).status, "corrupt");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("the logout marker masks stale settings but not a CLI file token", async () => {
  const directory = await fixture();
  try {
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ auth: { type: "oauth" }, keep: true }));
    markAntigravityLoggedOut(directory);
    assert.equal(inspectAntigravityAuth(directory, {}).status, "missing");
    await fs.writeFile(path.join(directory, "antigravity-oauth-token"), cliTokenJson("synthetic-cli-refresh"));
    assert.equal(inspectAntigravityAuth(directory, {}).status, "oauth-refreshable");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("the CLI token path follows the same home rules as the ACP tree", () => {
  const home = path.join(os.tmpdir(), "omp-cli-home");
  const suffix = path.join("antigravity-cli", "antigravity-oauth-token");
  assert.equal(resolveAntigravityCliTokenPath({ HOME: home }), path.join(home, ".gemini", suffix));
  assert.equal(resolveAntigravityCliTokenPath({ USERPROFILE: home }), path.join(home, ".gemini", suffix));
  assert.equal(resolveAntigravityCliTokenPath({ HOME: home, GEMINI_HOME: "~/g" }), path.join(home, "g", suffix));
  assert.equal(
    resolveAntigravityCliTokenPath({ HOME: home, GEMINI_HOME: path.join(home, "abs") }),
    path.join(home, "abs", suffix),
  );
});

test("Windows home variables and backslash prefixes resolve consistently", () => {
  const home = path.join(os.tmpdir(), "omp-windows-home");
  assert.equal(
    resolveAntigravityAcpDirectory({ USERPROFILE: home }),
    path.join(home, ".gemini", "antigravity-acp"),
  );
  assert.equal(
    resolveAntigravityAcpDirectory({ USERPROFILE: home, GEMINI_HOME: "~\\gemini" }),
    path.join(home, "gemini", "antigravity-acp"),
  );
});

// gcloud Application Default Credentials under a synthetic HOME, plus the ACP
// tree's settings file naming a GCP project (the agy "agent-platform" login).
async function adcFixture(settings: unknown): Promise<{ home: string; directory: string }> {
  const home = await fixture();
  const directory = path.join(home, ".gemini", "antigravity-acp");
  await fs.mkdir(directory, { recursive: true });
  await fs.mkdir(path.join(home, ".config", "gcloud"), { recursive: true });
  await fs.writeFile(path.join(home, ".config", "gcloud", "application_default_credentials.json"), "{}");
  if (settings !== undefined) {
    await fs.writeFile(path.join(directory, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings));
  }
  return { home, directory };
}

test("gcloud ADC with a configured GCP project is a usable login", async () => {
  const { home, directory } = await adcFixture({ gcp: { project: "synthetic-project", location: "us" } });
  try {
    const health = inspectAntigravityAuth(directory, { HOME: home });
    assert.equal(health.status, "gcp-adc");
    assert.equal(health.authType, "agent-platform");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("gcloud ADC needs a GCP project from settings or GOOGLE_CLOUD_PROJECT", async () => {
  const { home, directory } = await adcFixture({});
  try {
    assert.equal(inspectAntigravityAuth(directory, { HOME: home }).status, "missing");
    assert.equal(inspectAntigravityAuth(directory, { HOME: home, GOOGLE_CLOUD_PROJECT: "synthetic-project" }).status, "gcp-adc");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("a GCP project without ADC on disk is not a login", async () => {
  const { home, directory } = await adcFixture({ gcp: { project: "synthetic-project" } });
  try {
    await fs.rm(path.join(home, ".config", "gcloud", "application_default_credentials.json"));
    assert.equal(inspectAntigravityAuth(directory, { HOME: home }).status, "missing");
    // An explicit GOOGLE_APPLICATION_CREDENTIALS is authoritative, present or not.
    const explicit = path.join(home, "adc.json");
    assert.equal(inspectAntigravityAuth(directory, { HOME: home, GOOGLE_APPLICATION_CREDENTIALS: explicit }).status, "missing");
    await fs.writeFile(explicit, "{}");
    assert.equal(inspectAntigravityAuth(directory, { HOME: home, GOOGLE_APPLICATION_CREDENTIALS: explicit }).status, "gcp-adc");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("CLOUDSDK_CONFIG relocates the gcloud ADC lookup", async () => {
  const { home, directory } = await adcFixture({ gcp: { project: "synthetic-project" } });
  try {
    const relocated = path.join(home, "gcloud-config");
    assert.equal(inspectAntigravityAuth(directory, { HOME: home, CLOUDSDK_CONFIG: relocated }).status, "missing");
    await fs.mkdir(relocated);
    await fs.writeFile(path.join(relocated, "application_default_credentials.json"), "{}");
    assert.equal(inspectAntigravityAuth(directory, { HOME: home, CLOUDSDK_CONFIG: relocated }).status, "gcp-adc");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("the logout marker and a corrupt settings file both mask gcloud ADC", async () => {
  const { home, directory } = await adcFixture("{corrupt");
  try {
    assert.equal(inspectAntigravityAuth(directory, { HOME: home, GOOGLE_CLOUD_PROJECT: "synthetic-project" }).status, "corrupt");
    await fs.writeFile(path.join(directory, "settings.json"), JSON.stringify({ gcp: { project: "synthetic-project" } }));
    markAntigravityLoggedOut(directory);
    assert.equal(inspectAntigravityAuth(directory, { HOME: home }).status, "missing");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("whitespace or managed marker GEMINI_API_KEY is not treated as api-key-env", async () => {
  const directory = await fixture();
  try {
    assert.equal(inspectAntigravityAuth(directory, { GEMINI_API_KEY: "   " }).status, "missing");
    assert.equal(inspectAntigravityAuth(directory, { GEMINI_API_KEY: MANAGED_AUTH_MARKER }).status, "missing");
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("CLOUDSDK_CONFIG overrides APPDATA for gcloud ADC lookup", async () => {
  const { home, directory } = await adcFixture({ gcp: { project: "synthetic-project" } });
  try {
    const relocated = path.join(home, "custom-gcloud");
    const appDataGcloud = path.join(home, "AppData", "gcloud");
    await fs.mkdir(relocated, { recursive: true });
    await fs.mkdir(appDataGcloud, { recursive: true });
    await fs.writeFile(path.join(relocated, "application_default_credentials.json"), "{}");
    const health = inspectAntigravityAuth(directory, {
      HOME: home,
      APPDATA: path.join(home, "AppData"),
      CLOUDSDK_CONFIG: relocated,
    });
    assert.equal(health.status, "gcp-adc");
  } finally {
    await fs.rm(home, { recursive: true, force: true });
  }
});
