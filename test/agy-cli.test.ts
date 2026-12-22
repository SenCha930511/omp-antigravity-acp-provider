import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { gzipSync } from "node:zlib";

import {
  AGY_CLI_MANIFEST_BASE_URL,
  checkManagedAgyCliUpdate,
  ensureManagedAgyCli,
  inspectManagedAgyCli,
  isMuslLinux,
  managedAgyCliPlatformKey,
  managedAgyCliRoot,
  resolveManagedAgyCli,
  updateManagedAgyCli,
  type ManagedAgyCliOptions,
} from "../extension/runtime/agy-cli.ts";
import { withBridgeAgent } from "../extension/runtime/bridge-agent.ts";
import { resolveAntigravityAcpLaunch } from "../extension/runtime/acp/antigravity.ts";
import {
  resolveAcpPermissionProfile,
  resolveLaunchSpawn,
  resolveLaunchTarget,
  resolveRuntimeLaunchPlan,
} from "../extension/runtime/launch.ts";
import { prepareManagedRuntime } from "../extension/runtime/managed.ts";

const DAY_MS = 24 * 60 * 60_000;

function sha512(data: Buffer | string): string {
  return createHash("sha512").update(data).digest("hex");
}

function writeOctal(buffer: Buffer, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0").slice(-(length - 1));
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function tarHeader(name: string, size: number, mode = 0o755): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, mode);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header[156] = "0".charCodeAt(0);
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(sum.toString(8).padStart(6, "0").slice(-6), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function makeTarGz(entries: Array<{ name: string; content: Buffer | string }>): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content);
    parts.push(tarHeader(entry.name, data.length));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(parts));
}

interface Route {
  status?: number;
  body: Buffer | string;
  headers?: Record<string, string>;
}

function createFetch(routes: Record<string, Route>, calls: string[] = []): typeof fetch {
  return async (input, init) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input.url;
    calls.push(url);
    const route = routes[url];
    if (!route) return new Response("not found", { status: 404 });
    const body = typeof route.body === "string" ? route.body : new Uint8Array(route.body);
    return new Response(body, { status: route.status ?? 200, headers: route.headers });
  };
}

function manifestUrl(key: string): string {
  return `${AGY_CLI_MANIFEST_BASE_URL}/${key}.json`;
}

function artifactUrl(platform: string, arch: string, version: string): string {
  const suffix = platform === "win32" ? "cli_windows_x64.exe" : `cli_${platform}_${arch}.tar.gz`;
  return `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}/${suffix}`;
}

function manifestJson(version: string, url: string, hash: string): string {
  return JSON.stringify({ version, url, sha512: hash });
}

function installManagedCliFixture(
  home: string,
  version: string,
  options: { platform?: NodeJS.Platform; arch?: string; musl?: boolean; script?: string } = {},
): { root: string; binary: string; body: string } {
  const platform = options.platform ?? "darwin";
  const arch = options.arch ?? "arm64";
  const musl = options.musl ?? false;
  const script = options.script ?? `echo ${version}`;
  const root = managedAgyCliRoot(home);
  const binary = path.join(root, "versions", version, platform === "win32" ? "agy.exe" : "agy");
  fs.mkdirSync(path.dirname(binary), { recursive: true });
  const body = `#!/bin/sh\n${script}\n`;
  fs.writeFileSync(binary, body);
  fs.chmodSync(binary, 0o755);
  const url = artifactUrl(platform, arch, version);
  fs.writeFileSync(path.join(root, "install.json"), JSON.stringify({
    version,
    platform: managedAgyCliPlatformKey(platform, arch, musl),
    url,
    sha512: "0".repeat(128),
    binaryBytes: Buffer.byteLength(body),
    binarySha512: sha512(body),
    installedAt: "2026-01-01T00:00:00.000Z",
    checkedAt: "2026-01-01T00:00:00.000Z",
  }));
  return { root, binary, body };
}

function tempHome(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-cli-"));
}

function optionsFor(
  home: string,
  fetch: typeof fetch,
  overrides: Partial<ManagedAgyCliOptions> = {},
): ManagedAgyCliOptions {
  return {
    home,
    platform: "darwin",
    arch: "arm64",
    musl: false,
    fetch,
    ...overrides,
  };
}

test("managed agy CLI platform keys match the Google manifest names", () => {
  assert.equal(managedAgyCliPlatformKey("darwin", "arm64", false), "darwin_arm64");
  assert.equal(managedAgyCliPlatformKey("darwin", "x64", false), "darwin_amd64");
  assert.equal(managedAgyCliPlatformKey("linux", "x64", false), "linux_amd64");
  assert.equal(managedAgyCliPlatformKey("linux", "arm64", false), "linux_arm64");
  assert.equal(managedAgyCliPlatformKey("linux", "x64", true), "linux_amd64_musl");
  assert.equal(managedAgyCliPlatformKey("linux", "arm64", true), "linux_arm64_musl");
  assert.equal(managedAgyCliPlatformKey("win32", "x64", false), "windows_amd64");
  assert.equal(managedAgyCliPlatformKey("win32", "arm64", false), "windows_arm64");
  assert.equal(managedAgyCliPlatformKey("android", "arm64", false), "android_arm64");
  assert.throws(() => managedAgyCliPlatformKey("freebsd", "x64", false), /Unsupported Antigravity CLI platform/);
  assert.throws(() => managedAgyCliPlatformKey("linux", "ia32", false), /Unsupported Antigravity CLI architecture/);
});

test("manifest validation rejects untrusted URLs, bad hashes, and wrong artifact types before downloading", async () => {
  const key = "darwin_arm64";
  const goodUrl = artifactUrl("darwin", "arm64", "1.6.2");
  const goodHash = "a".repeat(128);
  const cases: Array<{ manifest: string | Route; expected: RegExp }> = [
    { manifest: manifestJson("1.6.2", "http://storage.googleapis.com/antigravity-public/x.tar.gz", goodHash), expected: /trusted storage\.googleapis\.com HTTPS URL/ },
    { manifest: manifestJson("1.6.2", "https://evil.example/antigravity-public/x.tar.gz", goodHash), expected: /trusted storage\.googleapis\.com HTTPS URL/ },
    { manifest: manifestJson("1.6.2", "https://storage.googleapis.com/antigravity-public/x.exe", goodHash), expected: /artifact type/ },
    { manifest: manifestJson("1.6.2", goodUrl, "abc"), expected: /SHA-512 is invalid/ },
    { manifest: manifestJson("bad", goodUrl, goodHash), expected: /version is invalid/ },
    { manifest: "{not json", expected: /malformed JSON/ },
    { manifest: { status: 500, body: "server error" }, expected: /returned HTTP 500/ },
  ];
  for (const item of cases) {
    const home = tempHome();
    try {
      const calls: string[] = [];
      const route = typeof item.manifest === "string" ? { body: item.manifest } : item.manifest;
      const fetch = createFetch({ [manifestUrl(key)]: route }, calls);
      await assert.rejects(
        updateManagedAgyCli(undefined, optionsFor(home, fetch)),
        item.expected,
      );
      assert.deepEqual(calls, [manifestUrl(key)], "only the manifest URL may be requested");
      assert.equal(resolveManagedAgyCli({ home, platform: "darwin", arch: "arm64", musl: false }), undefined);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
});

test("SHA-512 mismatch rejects the downloaded archive before extraction", async () => {
  const home = tempHome();
  try {
    const key = "darwin_arm64";
    const url = artifactUrl("darwin", "arm64", "1.6.2");
    const archive = makeTarGz([{ name: "antigravity", content: "#!/bin/sh\necho 1.6.2\n" }]);
    const wrongHash = sha512("different archive");
    const calls: string[] = [];
    const fetch = createFetch({
      [manifestUrl(key)]: { body: manifestJson("1.6.2", url, wrongHash) },
      [url]: { body: archive },
    }, calls);
    await assert.rejects(
      updateManagedAgyCli(undefined, optionsFor(home, fetch)),
      /SHA-512 mismatch/,
    );
    assert.deepEqual(calls, [manifestUrl(key), url]);
    assert.equal(fs.existsSync(path.join(managedAgyCliRoot(home), "install.json")), false);
    assert.equal(resolveManagedAgyCli({ home, platform: "darwin", arch: "arm64", musl: false }), undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("tar.gz extraction installs the antigravity executable and raw exe installs on Windows", async () => {
  const archiveHome = tempHome();
  const exeHome = tempHome();
  const missingHome = tempHome();
  try {
    const key = "darwin_arm64";
    const url = artifactUrl("darwin", "arm64", "1.6.2");
    const script = "#!/bin/sh\necho 1.6.2\n";
    const archive = makeTarGz([
      { name: "README.txt", content: "read me" },
      { name: "antigravity", content: script },
    ]);
    const progress: string[] = [];
    const fetch = createFetch({
      [manifestUrl(key)]: { body: manifestJson("1.6.2", url, sha512(archive)) },
      [url]: { body: archive, headers: { "content-length": String(archive.length) } },
    });
    const now = Date.parse("2026-02-03T04:05:06.000Z");
    const result = await updateManagedAgyCli(message => progress.push(message), optionsFor(archiveHome, fetch, { now: () => now }));
    const root = managedAgyCliRoot(archiveHome);
    const record = JSON.parse(fs.readFileSync(path.join(root, "install.json"), "utf8"));
    assert.match(record.payloadDir, /^1\.6\.2-[0-9a-f]{16}-[0-9a-f]{8}$/);
    const binary = path.join(root, "versions", record.payloadDir, "agy");
    assert.deepEqual(result, { version: "1.6.2", changed: true, binary });
    assert.equal(fs.readFileSync(binary, "utf8"), script);
    if (process.platform !== "win32") {
      assert.notEqual(fs.statSync(binary).mode & 0o111, 0);
    }
    assert.deepEqual(record, {
      version: "1.6.2",
      platform: "darwin_arm64",
      url,
      sha512: sha512(archive),
      binaryBytes: Buffer.byteLength(script),
      binarySha512: sha512(script),
      payloadDir: record.payloadDir,
      installedAt: new Date(now).toISOString(),
      checkedAt: new Date(now).toISOString(),
    });
    assert.ok(progress.some(message => message.includes("Downloading")));
    assert.ok(progress.some(message => message.includes("Extracting")));

    const winKey = "windows_amd64";
    const winUrl = artifactUrl("win32", "x64", "2.0.0");
    const exe = Buffer.from("MZ fixture windows executable");
    const winFetch = createFetch({
      [manifestUrl(winKey)]: { body: manifestJson("2.0.0", winUrl, sha512(exe)) },
      [winUrl]: { body: exe },
    });
    const winResult = await updateManagedAgyCli(undefined, optionsFor(exeHome, winFetch, {
      platform: "win32",
      arch: "x64",
      musl: false,
    }));
    const winRecord = JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(exeHome), "install.json"), "utf8"));
    const winBinary = path.join(managedAgyCliRoot(exeHome), "versions", winRecord.payloadDir, "agy.exe");
    assert.deepEqual(winResult, { version: "2.0.0", changed: true, binary: winBinary });
    assert.deepEqual(fs.readFileSync(winBinary), exe);
    assert.equal(winRecord.platform, "windows_amd64");
    assert.equal(winRecord.binaryBytes, exe.length);
    assert.equal(winRecord.binarySha512, sha512(exe));
    assert.deepEqual(
      resolveManagedAgyCli({ home: exeHome, platform: "win32", arch: "x64", musl: false })?.binary,
      winBinary,
    );

    const missingUrl = artifactUrl("darwin", "arm64", "3.0.0");
    const missingArchive = makeTarGz([{ name: "README.txt", content: "no executable here" }]);
    const missingFetch = createFetch({
      [manifestUrl(key)]: { body: manifestJson("3.0.0", missingUrl, sha512(missingArchive)) },
      [missingUrl]: { body: missingArchive },
    });
    await assert.rejects(
      updateManagedAgyCli(undefined, optionsFor(missingHome, missingFetch)),
      /does not contain an antigravity executable/,
    );
  } finally {
    fs.rmSync(archiveHome, { recursive: true, force: true });
    fs.rmSync(exeHome, { recursive: true, force: true });
    fs.rmSync(missingHome, { recursive: true, force: true });
  }
});

test("install records select the current version, prune old versions, and stay idempotent", async () => {
  const home = tempHome();
  try {
    let now = Date.parse("2026-03-01T00:00:00.000Z");
    const platformOptions = { platform: "darwin" as const, arch: "arm64", musl: false, now: () => now };
    const installVersion = async (version: string) => {
      const key = "darwin_arm64";
      const url = artifactUrl("darwin", "arm64", version);
      const archive = makeTarGz([{ name: "antigravity", content: `#!/bin/sh\necho ${version}\n` }]);
      const calls: string[] = [];
      const fetch = createFetch({
        [manifestUrl(key)]: { body: manifestJson(version, url, sha512(archive)) },
        [url]: { body: archive },
      }, calls);
      const result = await updateManagedAgyCli(undefined, optionsFor(home, fetch, platformOptions));
      return { result, calls, url, archive };
    };
    const versions = () => fs.readdirSync(path.join(managedAgyCliRoot(home), "versions")).sort();
    const record = () => JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(home), "install.json"), "utf8"));

    await installVersion("1.0.0");
    assert.equal(versions().length, 1);
    assert.match(versions()[0]!, /^1\.0\.0-/);
    await installVersion("1.1.0");
    assert.equal(versions().length, 2);
    assert.ok(versions().some(name => name.startsWith("1.0.0-")));
    assert.ok(versions().some(name => name.startsWith("1.1.0-")));
    const third = await installVersion("1.2.0");
    assert.equal(versions().length, 2);
    assert.ok(versions().some(name => name.startsWith("1.1.0-")));
    assert.ok(versions().some(name => name.startsWith("1.2.0-")));
    assert.equal(third.result.version, "1.2.0");
    assert.equal(third.result.changed, true);

    const resolved = resolveManagedAgyCli({ home, platform: "darwin", arch: "arm64", musl: false });
    assert.equal(resolved?.version, "1.2.0");
    assert.equal(resolved?.binary, path.join(managedAgyCliRoot(home), "versions", record().payloadDir, "agy"));
    assert.equal(fs.readFileSync(resolved!.binary, "utf8"), "#!/bin/sh\necho 1.2.0\n");
    assert.equal(
      resolveManagedAgyCli({ home, platform: "linux", arch: "arm64", musl: false }),
      undefined,
      "a record for another platform must not resolve",
    );

    // Re-checking the same version is idempotent and refreshes checkedAt only.
    const recordBefore = JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(home), "install.json"), "utf8"));
    now += 60 * 60_000;
    const key = "darwin_arm64";
    const calls: string[] = [];
    const sameFetch = createFetch({
      [manifestUrl(key)]: { body: manifestJson("1.2.0", third.url, sha512(third.archive)) },
    }, calls);
    const same = await updateManagedAgyCli(undefined, optionsFor(home, sameFetch, platformOptions));
    assert.deepEqual(same, { version: "1.2.0", changed: false, binary: resolved!.binary });
    assert.deepEqual(calls, [manifestUrl(key)], "an intact install must not re-download the archive");
    const recordAfter = JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(home), "install.json"), "utf8"));
    assert.equal(recordAfter.installedAt, recordBefore.installedAt);
    assert.equal(recordAfter.checkedAt, new Date(now).toISOString());

    // An intact newer install is never downgraded to an older manifest.
    const olderUrl = artifactUrl("darwin", "arm64", "1.1.0");
    const olderArchive = makeTarGz([{ name: "antigravity", content: "#!/bin/sh\necho 1.1.0\n" }]);
    const olderCalls: string[] = [];
    const olderFetch = createFetch({
      [manifestUrl(key)]: { body: manifestJson("1.1.0", olderUrl, sha512(olderArchive)) },
    }, olderCalls);
    const older = await updateManagedAgyCli(undefined, optionsFor(home, olderFetch, platformOptions));
    assert.equal(older.version, "1.2.0");
    assert.equal(older.changed, false);
    assert.deepEqual(olderCalls, [manifestUrl(key)]);
    assert.equal(versions().length, 2);
    assert.ok(versions().some(name => name.startsWith("1.1.0-")));
    assert.ok(versions().some(name => name.startsWith("1.2.0-")));

    // A missing binary invalidates the record until ensure repairs it.
    fs.rmSync(resolved!.binary);
    assert.equal(resolveManagedAgyCli({ home, platform: "darwin", arch: "arm64", musl: false }), undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("same-version replacement keeps the previous payload when the record write fails", async (t) => {
  const home = tempHome();
  try {
    const key = "darwin_arm64";
    const url = artifactUrl("darwin", "arm64", "1.6.2");
    const archiveA = makeTarGz([{ name: "antigravity", content: "#!/bin/sh\necho old\n" }]);
    const fetchA = createFetch({
      [manifestUrl(key)]: { body: manifestJson("1.6.2", url, sha512(archiveA)) },
      [url]: { body: archiveA },
    });
    const first = await updateManagedAgyCli(undefined, optionsFor(home, fetchA));
    const recordBefore = JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(home), "install.json"), "utf8"));

    const archiveB = makeTarGz([{ name: "antigravity", content: "#!/bin/sh\necho new\n" }]);
    const fetchB = createFetch({
      [manifestUrl(key)]: { body: manifestJson("1.6.2", url, sha512(archiveB)) },
      [url]: { body: archiveB },
    });
    const originalRename = fs.renameSync;
    let failRecordWrite = true;
    t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (failRecordWrite && String(to).endsWith("install.json")) {
        failRecordWrite = false;
        throw new Error("synthetic record write failure");
      }
      return originalRename(from, to);
    });
    await assert.rejects(updateManagedAgyCli(undefined, optionsFor(home, fetchB)), /synthetic record write failure/);
    assert.equal(fs.readFileSync(first.binary, "utf8"), "#!/bin/sh\necho old\n");
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(home), "install.json"), "utf8")),
      recordBefore,
      "the old record and payload must remain intact after a failed commit",
    );

    const second = await updateManagedAgyCli(undefined, optionsFor(home, fetchB));
    assert.equal(second.changed, true);
    assert.notEqual(second.binary, first.binary);
    assert.equal(fs.readFileSync(second.binary, "utf8"), "#!/bin/sh\necho new\n");
    assert.notEqual(
      JSON.parse(fs.readFileSync(path.join(managedAgyCliRoot(home), "install.json"), "utf8")).payloadDir,
      recordBefore.payloadDir,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("ensure respects runtimeUpdates, installs on demand, repairs damage, and schedules one background check per day", async () => {
  const manualHome = tempHome();
  const automaticHome = tempHome();
  try {
    const manualConfig = path.join(manualHome, "config.json");
    fs.writeFileSync(manualConfig, JSON.stringify({ runtimeUpdates: "manual" }));
    const notifyConfig = path.join(manualHome, "notify.json");
    fs.writeFileSync(notifyConfig, JSON.stringify({ runtimeUpdates: "notify" }));

    const key = "darwin_arm64";
    const url = artifactUrl("darwin", "arm64", "1.6.2");
    const archive = makeTarGz([{ name: "antigravity", content: "#!/bin/sh\necho 1.6.2\n" }]);
    const manifest = manifestJson("1.6.2", url, sha512(archive));
    const installFetch = createFetch({
      [manifestUrl(key)]: { body: manifest },
      [url]: { body: archive },
    });
    await updateManagedAgyCli(undefined, optionsFor(manualHome, installFetch));
    for (const configPath of [manualConfig, notifyConfig]) {
      let networkCalls = 0;
      const blockedFetch: typeof fetch = async () => {
        networkCalls += 1;
        throw new Error("manual/notify must not check the network for a valid install");
      };
      const resolved = await ensureManagedAgyCli(undefined, optionsFor(manualHome, blockedFetch, { configPath }));
      assert.equal(resolved.version, "1.6.2");
      assert.equal(networkCalls, 0);
    }

    // A missing install installs on demand even with manual updates configured.
    const missingHome = tempHome();
    try {
      const calls: string[] = [];
      const fetch = createFetch({
        [manifestUrl(key)]: { body: manifest },
        [url]: { body: archive },
      }, calls);
      const resolved = await ensureManagedAgyCli(undefined, optionsFor(missingHome, fetch, {
        configPath: path.join(missingHome, "config.json"),
      }));
      assert.equal(resolved.version, "1.6.2");
      assert.deepEqual(calls, [manifestUrl(key), url]);
    } finally {
      fs.rmSync(missingHome, { recursive: true, force: true });
    }

    // Same-size corruption fails the recorded SHA-512 check and is repaired on ensure.
    const binary = resolveManagedAgyCli({ home: manualHome, platform: "darwin", arch: "arm64", musl: false })!.binary;
    const corrupted = "#!/bin/sh\necho 9.9.9\n";
    assert.equal(Buffer.byteLength(corrupted), Buffer.byteLength("#!/bin/sh\necho 1.6.2\n"));
    fs.writeFileSync(binary, corrupted);
    const repairCalls: string[] = [];
    const repairFetch = createFetch({
      [manifestUrl(key)]: { body: manifest },
      [url]: { body: archive },
    }, repairCalls);
    const repaired = await ensureManagedAgyCli(undefined, optionsFor(manualHome, repairFetch, { configPath: manualConfig }));
    assert.equal(repaired.version, "1.6.2");
    assert.deepEqual(repairCalls, [manifestUrl(key), url]);
    const repairedBinary = resolveManagedAgyCli({ home: manualHome, platform: "darwin", arch: "arm64", musl: false })!.binary;
    assert.notEqual(repairedBinary, binary);
    assert.equal(fs.readFileSync(repairedBinary, "utf8"), "#!/bin/sh\necho 1.6.2\n");

    // Automatic mode schedules one background update check per 24 hours after a valid install.
    let fakeNow = Date.now() + 30 * DAY_MS;
    const autoConfig = path.join(automaticHome, "config.json");
    fs.writeFileSync(autoConfig, JSON.stringify({ runtimeUpdates: "automatic" }));
    const autoOptions = { ...optionsFor(automaticHome, installFetch), now: () => fakeNow, configPath: autoConfig };
    await updateManagedAgyCli(undefined, autoOptions);
    const nextUrl = artifactUrl("darwin", "arm64", "1.7.0");
    const nextArchive = makeTarGz([{ name: "antigravity", content: "#!/bin/sh\necho 1.7.0\n" }]);
    const nextManifest = manifestJson("1.7.0", nextUrl, sha512(nextArchive));
    const backgroundUpdates: Promise<void>[] = [];
    const firstCalls: string[] = [];
    const firstFetch = createFetch({
      [manifestUrl(key)]: { body: nextManifest },
      [nextUrl]: { body: nextArchive },
    }, firstCalls);
    const first = await ensureManagedAgyCli(undefined, {
      ...autoOptions,
      fetch: firstFetch,
      onBackgroundUpdate: promise => { backgroundUpdates.push(promise); },
    });
    assert.equal(first.version, "1.6.2", "ensure must not wait for the background update");
    assert.equal(backgroundUpdates.length, 1);
    await backgroundUpdates[0];
    assert.deepEqual(firstCalls, [manifestUrl(key), nextUrl]);
    assert.equal(resolveManagedAgyCli({ home: automaticHome, platform: "darwin", arch: "arm64", musl: false })?.version, "1.7.0");

    const secondCalls: string[] = [];
    const secondFetch = createFetch({
      [manifestUrl(key)]: { body: nextManifest },
      [nextUrl]: { body: nextArchive },
    }, secondCalls);
    const second = await ensureManagedAgyCli(undefined, {
      ...autoOptions,
      fetch: secondFetch,
      onBackgroundUpdate: promise => { backgroundUpdates.push(promise); },
    });
    assert.equal(second.version, "1.7.0");
    assert.equal(backgroundUpdates.length, 1, "the daily interval suppresses another background check");
    assert.deepEqual(secondCalls, []);

    fakeNow += DAY_MS + 1;
    const thirdCalls: string[] = [];
    const thirdFetch = createFetch({
      [manifestUrl(key)]: { body: nextManifest },
    }, thirdCalls);
    await ensureManagedAgyCli(undefined, {
      ...autoOptions,
      fetch: thirdFetch,
      onBackgroundUpdate: promise => { backgroundUpdates.push(promise); },
    });
    assert.equal(backgroundUpdates.length, 2);
    await backgroundUpdates[1];
    assert.deepEqual(thirdCalls, [manifestUrl(key)], "an up-to-date background check refreshes checkedAt without re-downloading");
    const status = await checkManagedAgyCliUpdate(true, {
      ...autoOptions,
      fetch: createFetch({ [manifestUrl(key)]: { body: nextManifest } }),
    });
    assert.equal(status.channel, "managed");
    assert.equal(status.installedVersion, "1.7.0");
    assert.equal(status.updateAvailable, false);
    assert.equal(inspectManagedAgyCli(autoOptions).approvedVersion, "1.7.0");
  } finally {
    fs.rmSync(manualHome, { recursive: true, force: true });
    fs.rmSync(automaticHome, { recursive: true, force: true });
  }
});

test("a stalled download aborts after the stall timeout", async () => {
  const home = tempHome();
  try {
    const key = "darwin_arm64";
    const url = artifactUrl("darwin", "arm64", "1.6.2");
    const manifest = manifestJson("1.6.2", url, "b".repeat(128));
    const fetch: typeof fetch = async (input, init) => {
      const target = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (target === manifestUrl(key)) return new Response(manifest, { status: 200 });
      if (target === url) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array([1, 2, 3]));
            init?.signal?.addEventListener("abort", () => {
              try {
                controller.error(new Error("aborted"));
              } catch {
                // The stream already closed.
              }
            });
          },
        });
        return new Response(stream, { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    await assert.rejects(
      updateManagedAgyCli(undefined, optionsFor(home, fetch, { stallTimeoutMs: 40 })),
      /stalled for 40 ms/,
    );
    assert.equal(resolveManagedAgyCli({ home, platform: "darwin", arch: "arm64", musl: false }), undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("managed CLI plans launch directly without a wrapper and share CLI permission and bridge behavior", { skip: process.platform === "win32" }, async () => {
  const home = tempHome();
  const gemini = path.join(home, "gemini");
  try {
    const { binary } = installManagedCliFixture(home, "1.6.2");
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const env = { PATH: "" };
    const plan = await resolveRuntimeLaunchPlan(stateDir, {
      env,
      home,
      platform: "darwin",
      arch: "arm64",
      musl: false,
    });
    assert.equal(plan.source, "managed");
    assert.equal(plan.installManaged, true);
    assert.equal(plan.cliPath, binary);
    assert.equal(plan.cliVersion, "1.6.2");
    assert.equal(plan.managedVersion, "1.6.2");
    assert.deepEqual(plan.target, {
      kind: "direct",
      value: { command: binary, args: ["acp", "--app_data_dir=antigravity-acp"] },
    });
    assert.deepEqual(plan.quota, { kind: "cli", cliPath: binary });
    assert.equal(fs.existsSync(path.join(stateDir, "agy-acp-cli.sh")), false);

    assert.deepEqual(resolveLaunchTarget(plan, { autoApproveProcess: true }), {
      command: binary,
      args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
    });
    assert.deepEqual(resolveLaunchSpawn(plan, "darwin", { autoApproveProcess: true }), {
      command: binary,
      args: ["acp", "--app_data_dir=antigravity-acp", "--dangerously-skip-permissions"],
    });
    assert.deepEqual(resolveAcpPermissionProfile(plan, "yolo"), {
      requestedMode: "yolo",
      wireMode: "default",
      autoApproveProcess: true,
    });
    assert.deepEqual(resolveAcpPermissionProfile(plan, "auto_edit"), {
      requestedMode: "auto_edit",
      wireMode: "accept-edits",
      autoApproveProcess: false,
    });

    const target = resolveLaunchTarget(plan);
    const bridged = withBridgeAgent(plan, target, "disabled", { GEMINI_HOME: gemini });
    assert.deepEqual(bridged, {
      command: binary,
      args: ["acp", "--app_data_dir=antigravity-acp", "--agent", "omp-acp-bridge"],
    });
    assert.equal(
      fs.existsSync(path.join(gemini, "config", "agents", "omp-acp-bridge.md")),
      true,
    );
    const requested = withBridgeAgent(plan, target, "disabled", { GEMINI_HOME: gemini, OMP_ACP_AGENT: "code-reviewer" });
    assert.deepEqual(requested, {
      command: binary,
      args: ["acp", "--app_data_dir=antigravity-acp", "--agent", "code-reviewer"],
    });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("auto falls back to an installed legacy .par when managed CLI preparation fails", async () => {
  const home = tempHome();
  try {
    const legacyRoot = path.join(home, ".local", "opt", "agy-acp", "current");
    fs.mkdirSync(legacyRoot, { recursive: true });
    const legacyBinary = path.join(legacyRoot, "agy_acp_server.par");
    fs.writeFileSync(legacyBinary, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(legacyBinary, 0o755);
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    const plan = await resolveRuntimeLaunchPlan(stateDir, {
      env: { PATH: "" },
      home,
      platform: "darwin",
      arch: "arm64",
      musl: false,
    });
    assert.equal(plan.source, "managed");
    assert.equal(plan.installManaged, true);
    assert.equal(plan.target, undefined);

    const prepared = await prepareManagedRuntime(plan, {
      home,
      platform: "darwin",
      arch: "arm64",
      musl: false,
      env: { PATH: "" },
      install: async () => { throw new Error("synthetic managed CLI failure"); },
    });
    assert.equal(prepared.source, "managed-acp");
    assert.equal(prepared.installManaged, false);
    assert.deepEqual(prepared.target, { kind: "direct", value: { command: legacyBinary, args: [] } });
    assert.deepEqual(prepared.quota, { kind: "acp", value: { command: legacyBinary, args: [] } });

    fs.rmSync(legacyRoot, { recursive: true, force: true });
    await assert.rejects(
      prepareManagedRuntime(plan, {
        home,
        platform: "darwin",
        arch: "arm64",
        musl: false,
        env: { PATH: "" },
        install: async () => { throw new Error("synthetic managed CLI failure"); },
      }),
      /synthetic managed CLI failure/,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("default sync launch resolution refuses an unverified managed CLI", (t) => {
  const home = tempHome();
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    AGY_ACP_BIN: process.env.AGY_ACP_BIN,
    PATH: process.env.PATH,
  };
  try {
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.AGY_ACP_BIN;
    process.env.PATH = "";
    if (os.homedir() !== home) {
      t.skip("os.homedir() does not follow HOME in this runtime");
      return;
    }
    const fixture = installManagedCliFixture(home, "1.6.2", {
      platform: process.platform,
      arch: process.arch,
      musl: process.platform === "linux" ? isMuslLinux(process.platform) : false,
    });
    const launch = resolveAntigravityAcpLaunch();
    assert.equal(launch.source, "managed");
    assert.equal(launch.command, fixture.binary);
    fs.writeFileSync(fixture.binary, fixture.body.replace("1.6.2", "9.9.9"));
    assert.throws(() => resolveAntigravityAcpLaunch(), /not installed/i);
  } finally {
    if (previous.HOME === undefined) delete process.env.HOME; else process.env.HOME = previous.HOME;
    if (previous.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = previous.USERPROFILE;
    if (previous.AGY_ACP_BIN === undefined) delete process.env.AGY_ACP_BIN; else process.env.AGY_ACP_BIN = previous.AGY_ACP_BIN;
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a pinned managed source fails closed when the managed CLI is missing", async () => {
  const home = tempHome();
  try {
    const stateDir = path.join(home, "state");
    fs.mkdirSync(stateDir, { recursive: true });
    fs.writeFileSync(path.join(stateDir, "config.json"), JSON.stringify({ runtimeSource: "managed" }));
    await assert.rejects(
      resolveRuntimeLaunchPlan(stateDir, {
        env: { PATH: "" },
        home,
        platform: "darwin",
        arch: "arm64",
        musl: false,
      }),
      /runtimeSource is "managed".*managed agy CLI is missing.*\/antigravity-acp update/,
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
