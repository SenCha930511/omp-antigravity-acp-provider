import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AccountStore, accountIdForEmail } from "../extension/account-store.ts";
import { inspectAccountEmail } from "../extension/runtime/acp/antigravity.ts";

const tempDirs: string[] = [];
function makeTemp(prefix: string) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(d);
  return d;
}

try {
const dir = makeTemp("omp-account-store-");
let clock = 1_000;
const store = new AccountStore(dir, { now: () => clock });

[["acct-a", "a@example.com"], ["acct-b", "b@example.com"]].forEach(([id, label]) => store.register(id, label));
assert.equal(store.list().length, 2);
assert.equal(store.homeOf("acct-a").endsWith(path.join("accounts", "acct-a")), true);
assert.equal(store.selectAccount(), "acct-a", "first selection is the oldest account");

store.markUsed("acct-a");
assert.equal(store.selectAccount(), "acct-b", "round-robin/LRU moves to the least recently used");

store.markQuotaExhausted("acct-b", 60_000);
assert.equal(store.isCoolingDown("acct-b"), true);
assert.equal(store.selectAccount(), "acct-a", "cooling account is skipped");
assert.equal(store.selectAccount(["acct-a"]), undefined, "no usable account when all are excluded or cooling");

clock += 61_000;
assert.equal(store.isCoolingDown("acct-b"), false, "cooldown expires");
store.clearQuotaExhaustion("acct-b");

const cfg = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) as { accounts?: unknown[]; permissions?: string };
assert.ok(Array.isArray(cfg.accounts) && cfg.accounts.length === 2, "registry persisted in config.json");

fs.writeFileSync(path.join(dir, "config.json"), JSON.stringify({ permissions: "auto_edit" }));
const preserve = new AccountStore(dir, { now: () => clock });
preserve.register("acct-c");
const after = JSON.parse(fs.readFileSync(path.join(dir, "config.json"), "utf8")) as { permissions?: string; accounts?: { id: string }[] };
assert.equal(after.permissions, "auto_edit", "existing config keys are preserved");
assert.deepEqual(after.accounts?.map(a => a.id), ["acct-c"]);

const b64url = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const email = "someone@example.com";
const token = JSON.stringify({ id_token: b64url({ alg: "RS256" }) + "." + b64url({ email }) + ".sig" });
assert.equal(inspectAccountEmail(dir), undefined);
const home = path.join(dir, "accounts", "acct-x", "antigravity-acp");
fs.mkdirSync(home, { recursive: true });
fs.writeFileSync(path.join(home, "acp_token.json"), token);
assert.equal(inspectAccountEmail(path.join(dir, "accounts", "acct-x")), email);
const reg = store.registerFromHome(path.join(dir, "accounts", "acct-x"));
assert.equal(reg?.id, accountIdForEmail(email));
assert.equal(reg?.label, email);


assert.throws(() => store.register("../evil"), /Invalid account id/);
assert.throws(() => store.register("primary"), /Invalid account id/);
assert.throws(() => store.homeOf("../evil"), /Invalid account id/);

const ffDir = makeTemp("omp-account-ff-");
const ff = new AccountStore(ffDir, { now: () => clock });
fs.writeFileSync(path.join(ffDir, "config.json"), JSON.stringify({ selector: "fill-first", accounts: [{ id: "f1" }, { id: "f2" }] }));
ff.markUsed("f1");
assert.equal(ff.selectAccount(), "f1", "fill-first keeps the first usable account");

const moveDir = makeTemp("omp-account-move-");
const move = new AccountStore(moveDir, { now: () => clock });
const pendingHome = move.homeOf("pending-1");
fs.mkdirSync(path.join(pendingHome, "antigravity-acp"), { recursive: true });
fs.writeFileSync(path.join(pendingHome, "antigravity-acp", "acp_token.json"), token);
const moved = move.registerFromHome(pendingHome, "pending-1");
assert.ok(moved, "registerFromHome returns a record");
assert.equal(moved.id, accountIdForEmail(email));
assert.equal(inspectAccountEmail(move.homeOf(moved.id)), email, "credentials moved to the hashed home");
assert.equal(move.get("pending-1"), undefined, "pending record removed after the move");

const cliPendingHome = move.homeOf("pending-cli");
const cliEmail = "cli-user@example.com";
const cliToken = JSON.stringify({
  id_token: b64url({ alg: "RS256" }) + "." + b64url({ email: cliEmail }) + ".sig",
  token: { refresh_token: "cli-refresh" },
});
fs.mkdirSync(path.join(cliPendingHome, "antigravity-acp"), { recursive: true });
fs.mkdirSync(path.join(cliPendingHome, ".gemini", "antigravity-acp"), { recursive: true });
fs.mkdirSync(path.join(cliPendingHome, ".gemini", "antigravity-cli"), { recursive: true });
fs.writeFileSync(path.join(cliPendingHome, "antigravity-acp", "antigravity-oauth-token"), cliToken);
fs.writeFileSync(path.join(cliPendingHome, ".gemini", "antigravity-acp", "antigravity-oauth-token"), cliToken);
fs.writeFileSync(path.join(cliPendingHome, ".gemini", "antigravity-cli", "antigravity-oauth-token"), cliToken);
const movedCli = move.registerFromHome(cliPendingHome, "pending-cli");
assert.ok(movedCli, "registerFromHome returns a record for pending CLI account");
assert.equal(movedCli.id, accountIdForEmail(cliEmail));
assert.equal(fs.existsSync(path.join(move.homeOf(movedCli.id), "antigravity-acp", "antigravity-oauth-token")), true);
assert.equal(fs.existsSync(path.join(move.homeOf(movedCli.id), ".gemini", "antigravity-acp", "antigravity-oauth-token")), true);
assert.equal(fs.existsSync(path.join(move.homeOf(movedCli.id), ".gemini", "antigravity-cli", "antigravity-oauth-token")), true);
assert.equal(fs.existsSync(path.join(cliPendingHome, "antigravity-acp")), false, "pending antigravity-acp moved completely");
assert.equal(fs.existsSync(path.join(cliPendingHome, ".gemini")), false, "pending .gemini moved completely");
if (process.platform !== "win32") {
	assert.equal(fs.statSync(move.homeOf(movedCli.id)).mode & 0o777, 0o700, "targetHome created with 0700 mode");
}

// Trailing path.sep matching targetHome must not self-delete credentials.
const trailingHome = move.homeOf(movedCli.id) + path.sep;
const reRegistered = move.registerFromHome(trailingHome, "pending-trailing");
assert.equal(reRegistered?.id, movedCli.id);
assert.equal(fs.existsSync(path.join(move.homeOf(movedCli.id), ".gemini", "antigravity-acp", "antigravity-oauth-token")), true);
assert.equal(fs.existsSync(path.join(move.homeOf(movedCli.id), "antigravity-acp", "antigravity-oauth-token")), true);

// Pending home with only .gemini clears stale targetHome/antigravity-acp/logged-out.
const staleLogoutEmail = "stale-logout@example.com";
const staleLogoutId = accountIdForEmail(staleLogoutEmail);
const staleTarget = move.homeOf(staleLogoutId);
fs.mkdirSync(path.join(staleTarget, "antigravity-acp"), { recursive: true });
fs.writeFileSync(path.join(staleTarget, "antigravity-acp", "logged-out"), "{}\n");
const geminiOnlyPending = move.homeOf("pending-gemini-only");
const geminiOnlyToken = JSON.stringify({
	id_token: b64url({ alg: "RS256" }) + "." + b64url({ email: staleLogoutEmail }) + ".sig",
	token: { refresh_token: "fresh" },
});
fs.mkdirSync(path.join(geminiOnlyPending, ".gemini", "antigravity-acp"), { recursive: true });
fs.writeFileSync(path.join(geminiOnlyPending, ".gemini", "antigravity-acp", "antigravity-oauth-token"), geminiOnlyToken);
move.register("pending-gemini-only");
const staleMoved = move.registerFromHome(geminiOnlyPending, "pending-gemini-only");
assert.equal(staleMoved?.id, staleLogoutId);
assert.equal(fs.existsSync(path.join(staleTarget, "antigravity-acp", "logged-out")), false, "stale logged-out marker cleared");
assert.equal(move.get("pending-gemini-only"), undefined, "pending record removed after moving .gemini");

// Existing targetHome/.gemini must be preserved if moving/copying fails.
const failEmail = "fail-move@example.com";
const failId = accountIdForEmail(failEmail);
const failTarget = move.homeOf(failId);
fs.mkdirSync(path.join(failTarget, ".gemini", "antigravity-acp"), { recursive: true });
fs.writeFileSync(path.join(failTarget, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "existing-token");
const failPending = move.homeOf("pending-fail");
const failPendingToken = JSON.stringify({
	id_token: b64url({ alg: "RS256" }) + "." + b64url({ email: failEmail }) + ".sig",
	token: { refresh_token: "new-token" },
});
fs.mkdirSync(path.join(failPending, ".gemini", "antigravity-acp"), { recursive: true });
fs.writeFileSync(path.join(failPending, ".gemini", "antigravity-acp", "antigravity-oauth-token"), failPendingToken);
move.register("pending-fail");
const origCpSync = fs.cpSync;
fs.cpSync = () => { throw new Error("simulated copy failure"); };
try {
	move.registerFromHome(failPending, "pending-fail");
} finally {
	fs.cpSync = origCpSync;
}
assert.equal(
	fs.readFileSync(path.join(failTarget, ".gemini", "antigravity-acp", "antigravity-oauth-token"), "utf8"),
	"existing-token",
	"existing targetHome/.gemini must survive a failed move",
);
assert.ok(move.get("pending-fail"), "pending record must be retained when move fails");


const delDir = makeTemp("omp-account-del-");
const del = new AccountStore(delDir, { now: () => clock });
del.register("gone-1");
del.register("keep-1");
assert.equal(del.remove("gone-1"), true);
assert.equal(del.get("gone-1"), undefined, "removed account stays removed after save merge");
del.register("keep-2");
assert.equal(del.get("gone-1"), undefined, "later saves do not resurrect a removed account");
assert.deepEqual(del.list().map(a => a.id).sort(), ["keep-1", "keep-2"]);

const lockDir = makeTemp("omp-account-lock-");
const lockStore = new AccountStore(lockDir, { now: () => clock });
const lockPath = path.join(lockDir, "config.json.lock");
fs.writeFileSync(lockPath, JSON.stringify({ pid: 99_999_999, at: Date.now() }));
lockStore.register("after-dead-pid");
assert.equal(lockStore.get("after-dead-pid")?.id, "after-dead-pid", "a dead-pid lock is cleared");
fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
const old = new Date(Date.now() - 60_000);
fs.utimesSync(lockPath, old, old);
lockStore.register("after-stale-lock");
assert.equal(lockStore.get("after-stale-lock")?.id, "after-stale-lock", "an expired lock is cleared");

console.log("Account store selection, cooldown and registry persistence: PASS");
} finally {
  for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
}
