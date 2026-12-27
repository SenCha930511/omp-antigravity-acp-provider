import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import { AntigravityAcpError } from "../extension/runtime/acp/errors.ts";
import { isMuslLinux, managedAgyCliPlatformKey, managedAgyCliRoot } from "../extension/runtime/agy-cli.ts";
import { AGY_OAUTH_CLIENT_ID, AgyAuthUrlParser, agyAuthorizationCode } from "../extension/runtime/acp/login.ts";
import { createAntigravityProvider } from "../extension/runtime/provider.ts";
import { AntigravityRuntime, runAgy, type ManualGoogleLoginInteraction } from "../extension/runtime/runtime.ts";
import { createLoginStub, watchForFile, type LoginStubOptions } from "./fixtures/login-stub.ts";

const ENV_KEYS = [
  "HOME", "USERPROFILE", "GEMINI_HOME", "OMP_ACP_LOGIN_BIN", "OMP_ACP_LOGIN_MODE",
  "PATH", "Path", "AGY_ACP_BIN", "SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY",
] as const;

function saveEnv() {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) saved.set(key, process.env[key]);
  return {
    set(key: string, value: string | undefined) {
      if (!saved.has(key)) saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    },
    restore() {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

function tempRoot(t: TestContext, prefix: string): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function authUrl(params: { clientId?: string; state?: string } = {}): string {
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", params.clientId ?? AGY_OAUTH_CLIENT_ID);
  url.searchParams.set("redirect_uri", "http://127.0.0.1:1234/");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", "openid email");
  if (params.state) url.searchParams.set("state", params.state);
  return url.toString();
}

function isAuthError(error: unknown, forbidden: readonly string[] = []): boolean {
  return (
    error instanceof AntigravityAcpError &&
    error.code === "auth" &&
    forbidden.every(text => !error.message.includes(text))
  );
}

function loginRuntime(connections: unknown[] = []): AntigravityRuntime {
  return new AntigravityRuntime((options) => {
    connections.push(options);
    const exit = Promise.withResolvers<void>();
    const connection = {
      process: { alive: true, exited: exit.promise },
      async initialize() { return { protocolVersion: 1, agentCapabilities: {} }; },
      async newSession() { return { sessionId: "login-session", configOptions: [] }; },
      async discardSession() {},
      async close() {
        connection.process.alive = false;
        exit.resolve();
      },
    };
    return connection as never;
  }, "yolo", { get: () => undefined, save: () => undefined, remove: () => undefined } as never);
}

function manualLoginFixture(t: TestContext, build: (root: string) => Omit<LoginStubOptions, "dir">) {
  const root = tempRoot(t, "agy-login-manual-");
  const saved = saveEnv();
  t.after(saved.restore);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  saved.set("HOME", home);
  saved.set("USERPROFILE", home);
  saved.set("GEMINI_HOME", path.join(root, "gemini"));
  saved.set("OMP_ACP_LOGIN_MODE", "manual");
  const stub = createLoginStub({ ...build(root), dir: path.join(root, "stub") });
  saved.set("OMP_ACP_LOGIN_BIN", stub.bin);
  const connections: unknown[] = [];
  const runtime = loginRuntime(connections);
  t.after(() => runtime.close().catch(() => undefined));
  return { root, stub, runtime, connections };
}

test("AgyAuthUrlParser returns a URL split across chunks and discards non-URL lines", () => {
  const url = authUrl({ state: "chunked" });
  const parser = new AgyAuthUrlParser();
  assert.equal(parser.push("Starting Google sign-in\nPaste the code later\nOpen this URL: "), undefined);
  assert.equal(parser.push(url.slice(0, 17)), undefined);
  assert.equal(parser.push(url.slice(17)), undefined);
  assert.equal(parser.push("\n"), url);
  assert.equal(parser.push(`another ${url}\n`), undefined);

  const buffered = new AgyAuthUrlParser();
  const bytes = Buffer.from(`noise line\n${url}\n`, "utf8");
  assert.equal(buffered.push(bytes.subarray(0, 10)), undefined);
  assert.equal(buffered.push(bytes.subarray(10, bytes.length - 1)), undefined);
  assert.equal(buffered.push(bytes.subarray(bytes.length - 1)), url);
});

test("AgyAuthUrlParser accepts ESC, newline, CRLF, and EOF terminators", () => {
  const url = authUrl({ state: "terminators" });
  for (const terminator of ["\x1b[0m", "\n", "\r\n", " "]) {
    const parser = new AgyAuthUrlParser();
    assert.equal(parser.push(`Open this URL: ${url}${terminator}rest`), url);
  }
  const eof = new AgyAuthUrlParser();
  assert.equal(eof.push(url), undefined);
  assert.equal(eof.push("", true), url);
});

test("AgyAuthUrlParser rejects oversized output and wrong clients without echoing output", () => {
  const sentinel = "OVERSIZED_RAW_OUTPUT_SENTINEL";
  assert.throws(
    () => new AgyAuthUrlParser().push(`${sentinel}${"x".repeat(64 * 1024)}`),
    (error: unknown) => isAuthError(error, [sentinel]),
  );
  const overlong = `${authUrl()}&state=${"y".repeat(64 * 1024)}`;
  assert.throws(
    () => new AgyAuthUrlParser().push(overlong),
    (error: unknown) => isAuthError(error, [authUrl(), "accounts.google.com"]),
  );

  const noisy = new AgyAuthUrlParser();
  assert.equal(noisy.push("progress line\n".repeat(10_000)), undefined);
  const url = authUrl({ state: "after-noise" });
  assert.equal(noisy.push(`${url}\n`), url);

  const wrongClient = authUrl({ clientId: "wrong-client-id", state: "WRONG_CLIENT_SENTINEL" });
  assert.throws(
    () => new AgyAuthUrlParser().push(`${wrongClient}\n`),
    (error: unknown) => isAuthError(error, [wrongClient, "wrong-client-id", "WRONG_CLIENT_SENTINEL", "accounts.google.com"]),
  );
});

test("AgyAuthUrlParser accepts the client printed by agy login and still rejects other clients", () => {
  const agyLogin = authUrl({ clientId: "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com" });
  assert.equal(new AgyAuthUrlParser().push(`${agyLogin}\n`), agyLogin);

  const acpTerminal = authUrl({ clientId: "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com", state: "ACP_TERMINAL_SENTINEL" });
  assert.throws(
    () => new AgyAuthUrlParser().push(`${acpTerminal}\n`),
    (error: unknown) => isAuthError(error, [acpTerminal, "1071006060591", "ACP_TERMINAL_SENTINEL"]),
  );
});

test("agyAuthorizationCode extracts callback codes and rejects invalid pastes without echoing them", () => {
  assert.equal(agyAuthorizationCode("  plain-code-123  "), "plain-code-123");
  assert.equal(
    agyAuthorizationCode("http://127.0.0.1:4321/?state=abc&code=callback%2Fcode"),
    "callback/code",
  );
  assert.equal(agyAuthorizationCode("https://localhost/callback?code=code-456"), "code-456");

  assert.throws(() => agyAuthorizationCode("   "), (error: unknown) => isAuthError(error));
  assert.throws(
    () => agyAuthorizationCode("first-line\nINJECTED_PASTE_SENTINEL"),
    (error: unknown) => isAuthError(error, ["first-line", "INJECTED_PASTE_SENTINEL"]),
  );
  assert.throws(
    () => agyAuthorizationCode("http://127.0.0.1:4321/?code=first%0Asecond"),
    (error: unknown) => isAuthError(error, ["first", "second"]),
  );
  assert.throws(
    () => agyAuthorizationCode("http://127.0.0.1:4321/?state=abc"),
    (error: unknown) => isAuthError(error),
  );
  assert.throws(() => agyAuthorizationCode("http://"), (error: unknown) => isAuthError(error));
  assert.throws(
    () => agyAuthorizationCode("ftp://example.com/?code=abc"),
    (error: unknown) => isAuthError(error),
  );
});

for (const stream of ["stdout", "stderr"] as const) {
  test(`manual login reads the Google URL from ${stream} and writes the pasted code to stdin`, async (t) => {
    const url = authUrl({ state: "state-manual" });
    const fixture = manualLoginFixture(t, root => ({
      statusExit: 0,
      loginExit: 0,
      outputs: [{ stream, text: `Open this URL in your browser:\n${url}\n` }],
      codePath: path.join(root, "code.txt"),
    }));
    const shown: Array<{ url: string; instructions: string }> = [];
    const promptSignals: boolean[] = [];
    await fixture.runtime.loginGoogle(undefined, undefined, {
      showAuthorizationUrl(shownUrl, instructions) {
        shown.push({ url: shownUrl, instructions });
      },
      promptForCallback: async (signal) => {
        promptSignals.push(signal.aborted);
        return `http://127.0.0.1:54321/?state=state-manual&code=manual-code-${stream}`;
      },
    });
    assert.equal(shown.length, 1);
    assert.equal(shown[0]!.url, url);
    assert.match(shown[0]!.instructions, /Open this URL/);
    assert.deepEqual(promptSignals, [false]);
    assert.equal(fs.readFileSync(path.join(fixture.root, "code.txt"), "utf8").trim(), `manual-code-${stream}`);
    assert.equal(fixture.connections.length, 1);
    const log = fs.readFileSync(fixture.stub.log, "utf8").replace(/\r\n?/g, "\n").trim().split("\n");
    assert.deepEqual(log, ["login --status", "login --no-browser"]);
  });
}

test("manual login rejects wrong-client output without leaking raw CLI output", async (t) => {
  const sentinel = "RAW_CLI_OUTPUT_SENTINEL";
  const wrongClient = authUrl({ clientId: "wrong-client-id", state: sentinel });
  const fixture = manualLoginFixture(t, root => ({
    statusExit: 0,
    loginExit: 0,
    outputs: [
      { stream: "stderr", text: `${sentinel} progress line\n` },
      { stream: "stdout", text: `${wrongClient}\n` },
    ],
    codePath: path.join(root, "code.txt"),
  }));
  await assert.rejects(
    fixture.runtime.loginGoogle(undefined, undefined, {
      showAuthorizationUrl() { assert.fail("an invalid URL must not be shown"); },
      promptForCallback: async () => "never-submitted",
    }),
    (error: unknown) => isAuthError(error, [sentinel, wrongClient, "wrong-client-id", "accounts.google.com"]),
  );
  assert.equal(fs.existsSync(path.join(fixture.root, "code.txt")), false);
});

test("manual login rejects a newline-containing paste before writing stdin", async (t) => {
  const url = authUrl({ state: "state-invalid-paste" });
  const fixture = manualLoginFixture(t, root => ({
    statusExit: 0,
    loginExit: 0,
    outputs: [{ stream: "stdout", text: `${url}\n` }],
    codePath: path.join(root, "code.txt"),
  }));
  await assert.rejects(
    fixture.runtime.loginGoogle(undefined, undefined, {
      showAuthorizationUrl() {},
      promptForCallback: async () => "first-line\nINJECTED_PASTE_SENTINEL",
    }),
    (error: unknown) => isAuthError(error, ["first-line", "INJECTED_PASTE_SENTINEL"]),
  );
  assert.equal(fs.existsSync(path.join(fixture.root, "code.txt")), false);
});

test("manual login fails cleanly when the callback prompt rejects", async (t) => {
  const url = authUrl({ state: "state-prompt-reject" });
  const fixture = manualLoginFixture(t, root => ({
    statusExit: 0,
    loginExit: 0,
    outputs: [{ stream: "stderr", text: `${url}\n` }],
    codePath: path.join(root, "code.txt"),
  }));
  await assert.rejects(
    fixture.runtime.loginGoogle(undefined, undefined, {
      showAuthorizationUrl() {},
      promptForCallback: async () => { throw new Error("prompt cancelled by user"); },
    }),
    (error: unknown) => isAuthError(error, ["prompt cancelled by user"]),
  );
  assert.equal(fs.existsSync(path.join(fixture.root, "code.txt")), false);
});

test("runAgy enforces the authorization URL start timeout and kills the CLI", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());
  const root = tempRoot(t, "agy-login-url-timeout-");
  const started = path.join(root, "started");
  const codePath = path.join(root, "code.txt");
  const stub = createLoginStub({
    dir: path.join(root, "stub"),
    statusExit: 0,
    loginExit: 0,
    startedPath: started,
    codePath,
  });
  const watch = watchForFile(started);
  t.after(() => watch.close());
  const pending = runAgy(["login", "--no-browser"], {
    bin: stub.bin,
    timeoutMs: 10 * 60_000,
    urlStartTimeoutMs: 1_000,
    interactive: {
      onUrl() { assert.fail("no authorization URL was printed"); },
      promptForCode: async () => "code",
    },
  });
  await watch.promise;
  let settled = false;
  void pending.then(() => { settled = true; }, () => { settled = true; });
  t.mock.timers.tick(999);
  await Promise.resolve();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(pending, (error: unknown) => isAuthError(error));
  assert.equal(fs.existsSync(codePath), false);
});

test("loginGoogle fails fast with CLI guidance when no login binary exists", async (t) => {
  const root = tempRoot(t, "agy-login-no-binary-");
  const saved = saveEnv();
  t.after(saved.restore);
  const emptyPath = path.join(root, "empty-path");
  fs.mkdirSync(emptyPath, { recursive: true });
  saved.set("OMP_ACP_LOGIN_BIN", undefined);
  saved.set("AGY_ACP_BIN", undefined);
  saved.set("PATH", emptyPath);
  saved.set("Path", emptyPath);
  saved.set("HOME", path.join(root, "home"));
  saved.set("USERPROFILE", path.join(root, "home"));
  saved.set("GEMINI_HOME", path.join(root, "gemini"));
  let spawns = 0;
  const runtime = new AntigravityRuntime(() => {
    spawns++;
    throw new Error("connection must not spawn");
  }, "yolo");
  t.after(() => runtime.close().catch(() => undefined));
  await assert.rejects(
    runtime.loginGoogle(),
    (error: unknown) =>
      isAuthError(error) &&
      /agy CLI/.test(error.message) &&
      /OMP_ACP_LOGIN_BIN/.test(error.message) &&
      /runtimeSource auto\/managed/.test(error.message),
  );
  assert.equal(spawns, 0);
});

test("loginGoogle rejects an explicitly configured missing OMP_ACP_LOGIN_BIN without falling back", async (t) => {
  const root = tempRoot(t, "agy-login-invalid-bin-");
  const saved = saveEnv();
  t.after(saved.restore);
  const stub = createLoginStub({ dir: path.join(root, "stub"), statusExit: 0, loginExit: 0 });
  saved.set("OMP_ACP_LOGIN_BIN", path.join(root, "missing-agy"));
  let spawns = 0;
  const runtime = new AntigravityRuntime(() => {
    spawns++;
    throw new Error("connection must not spawn");
  }, "yolo");
  runtime.setLoginCliPath(() => stub.bin);
  t.after(() => runtime.close().catch(() => undefined));
  await assert.rejects(
    runtime.loginGoogle(),
    (error: unknown) =>
      isAuthError(error) &&
      /OMP_ACP_LOGIN_BIN/.test(error.message) &&
      /missing or not executable/i.test(error.message),
  );
  assert.equal(spawns, 0);
  assert.equal(fs.existsSync(stub.log), false);
});

test("loginGoogle keeps the status then browser login sequence with a valid OMP_ACP_LOGIN_BIN", async (t) => {
  const root = tempRoot(t, "agy-login-valid-bin-");
  const saved = saveEnv();
  t.after(saved.restore);
  const home = path.join(root, "home");
  fs.mkdirSync(home, { recursive: true });
  saved.set("HOME", home);
  saved.set("USERPROFILE", home);
  saved.set("GEMINI_HOME", path.join(root, "gemini"));
  saved.set("OMP_ACP_LOGIN_MODE", "browser");
  const stub = createLoginStub({ dir: path.join(root, "stub"), statusExit: 1, loginExit: 0 });
  saved.set("OMP_ACP_LOGIN_BIN", stub.bin);
  const connections: unknown[] = [];
  const runtime = loginRuntime(connections);
  t.after(() => runtime.close().catch(() => undefined));
  await runtime.loginGoogle();
  assert.equal(connections.length, 1);
  const log = fs.readFileSync(stub.log, "utf8").replace(/\r\n?/g, "\n").trim().split("\n");
  assert.deepEqual(log, ["login --status", "login"]);
});

test("login refuses a tampered managed CLI after standalone fallback", async (t) => {
  const home = tempRoot(t, "agy-login-managed-integrity-");
  const saved = saveEnv();
  t.after(saved.restore);
  saved.set("HOME", home);
  saved.set("USERPROFILE", home);
  saved.set("GEMINI_HOME", path.join(home, "gemini"));
  saved.set("PATH", "");
  saved.set("AGY_ACP_BIN", undefined);
  saved.set("OMP_ACP_LOGIN_BIN", undefined);
  saved.set("OMP_ACP_LOGIN_MODE", "browser");
  if (os.homedir() !== home) {
    t.skip("os.homedir() does not follow HOME in this runtime");
    return;
  }
  const platformKey = managedAgyCliPlatformKey(process.platform, process.arch, isMuslLinux(process.platform));
  const root = managedAgyCliRoot(home);
  const directory = path.join(root, "versions", "1.6.2");
  fs.mkdirSync(directory, { recursive: true });
  const binary = path.join(directory, process.platform === "win32" ? "agy.exe" : "agy");
  const original = `#!/bin/sh\necho 1.6.2\n${"#".repeat(256)}\n`;
  fs.writeFileSync(binary, original);
  fs.chmodSync(binary, 0o755);
  const suffix = process.platform === "win32" ? ".exe" : ".tar.gz";
  fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({
    version: "1.6.2",
    platform: platformKey,
    url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/1.6.2/cli_${platformKey}${suffix}`,
    sha512: "0".repeat(128),
    binaryBytes: Buffer.byteLength(original),
    binarySha512: createHash("sha512").update(original).digest("hex"),
    installedAt: "2026-01-01T00:00:00.000Z",
    checkedAt: "2026-01-01T00:00:00.000Z",
  }));
  const marker = path.join(home, "tampered-login-ran");
  const prefix = `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`;
  const tampered = prefix + "#".repeat(Buffer.byteLength(original) - Buffer.byteLength(prefix) - 1) + "\n";
  assert.equal(Buffer.byteLength(tampered), Buffer.byteLength(original));
  fs.writeFileSync(binary, tampered);
  fs.chmodSync(binary, 0o755);
  const legacyDir = path.join(home, ".local", "opt", "agy-acp", "current");
  fs.mkdirSync(legacyDir, { recursive: true });
  const legacy = path.join(legacyDir, process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par");
  fs.writeFileSync(legacy, "fixture legacy runtime");
  fs.chmodSync(legacy, 0o755);
  const previousFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("offline"); };
  try {
    const runtime = new AntigravityRuntime();
    await assert.rejects(runtime.loginGoogle(), /Google login needs the agy CLI/);
    assert.equal(fs.existsSync(marker), false);
    await runtime.close().catch(() => undefined);
  } finally {
    globalThis.fetch = previousFetch;
    saved.restore();
  }
});

test("provider callback prompt marks the pasted code as secret", async () => {
  const url = authUrl({ state: "provider" });
  let shown = "";
  const fakeRuntime = {
    currentAccount: () => undefined,
    async loginGoogle(
      _signal?: AbortSignal,
      _onProgress?: (message: string) => void,
      manual?: ManualGoogleLoginInteraction,
    ) {
      assert.ok(manual);
      manual.showAuthorizationUrl(url, "Open this URL in a browser on your local machine.");
      shown = await manual.promptForCallback(new AbortController().signal);
    },
  } as unknown as AntigravityRuntime;
  const { provider } = createAntigravityProvider(fakeRuntime);
  const prompts: Array<{ type?: string; message: string; placeholder?: string; secret?: boolean }> = [];
  const result = await provider.auth.oauth.login({
    signal: new AbortController().signal,
    notify() {},
    async prompt(request) {
      prompts.push(request);
      return "http://127.0.0.1:4567/?state=provider&code=provider-code";
    },
  });
  assert.equal(result.type, "oauth");
  assert.equal(shown, "http://127.0.0.1:4567/?state=provider&code=provider-code");
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0]!.type, "manual_code");
  assert.equal(prompts[0]!.secret, true);
  assert.equal(prompts[0]!.message, "Paste the final localhost callback URL (or authorization code):");
  assert.equal(prompts[0]!.placeholder, "http://127.0.0.1:PORT/?state=…&code=…");
});
