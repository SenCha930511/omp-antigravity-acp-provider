import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

// Legacy global Linux Secret Service items. Isolated profiles store tokens in
// files; these entries are only inspected by legacy login detection/diagnostics
// and removed by an explicit `logout --global`.
// `service=gemini`, `username=antigravity`.
// agy 1.6+ stores its unified login under `antigravity-unified`; older runtimes
// use `antigravity` (or `antigravity-acp` for the managed runtime).
const USERNAMES = ["antigravity-unified", "antigravity", "antigravity-acp"] as const;
const lookupArgs = (username: string) => ["lookup", "service", "gemini", "username", username];
const clearArgs = (username: string) => ["clear", "service", "gemini", "username", username];

const INSPECT_FAILURE = "Unable to inspect the Antigravity keyring entry";
const REMOVE_FAILURE = "Unable to remove the Antigravity keyring entry";

// stderr of a Secret Service client that has no usable keyring to talk to.
// Matched in memory only: captured stderr is never logged, persisted, or put
// into an error message.
const UNAVAILABLE_STDERR = /autolaunch D-Bus|StartServiceByName for org\.freedesktop\.secrets|org\.freedesktop\.secret|No such interface|secret service|Secret Service|keyring|Keyring|locked|Locked|D-Bus|DBus/;

// The real secret-tool boundary, with its own binary parameter so tests can
// drive a stub executable through the same code path. argv-only: no shell
// interpolation, a hard timeout, and a bounded capture buffer.
export function runSecretTool(args: string[], bin = "secret-tool"): Promise<string> {
  const options = { timeout: 3000, maxBuffer: 64 * 1024, stdio: ["ignore", "pipe", "pipe"] as const, encoding: "utf8" as const };
  return execFileAsync(bin, args, options).then(result => String(result.stdout));
}

interface ExecFailure {
  code?: unknown;
  killed?: unknown;
  signal?: unknown;
  stderr?: unknown;
}

function execFailure(error: unknown): ExecFailure | undefined {
  return typeof error === "object" && error !== null ? error as ExecFailure : undefined;
}

function terminated(failure: ExecFailure): boolean {
  return failure.killed === true || typeof failure.signal === "string";
}

function serviceUnavailable(failure: ExecFailure): boolean {
  return failure.code === "ENOENT"
    || (typeof failure.stderr === "string" && UNAVAILABLE_STDERR.test(failure.stderr));
}

function validEmail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(trimmed) ? trimmed : undefined;
}

function extractEmailFromKeyringPayload(stdout: string): string | undefined {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { id_token_email?: unknown; id_token?: unknown } | null;
    const direct = validEmail(parsed?.id_token_email);
    if (direct) return direct;
    const idToken = parsed?.id_token;
    if (typeof idToken === "string" && idToken.includes(".")) {
      const claims = JSON.parse(Buffer.from(idToken.split(".")[1]!, "base64url").toString("utf8")) as { email?: unknown };
      return validEmail(claims?.email);
    }
  } catch { /* Non-JSON or malformed payload; ignore without surfacing secrets. */ }
  return undefined;
}


// Linux Secret Service operations behind one mutable object so offline command
// tests can substitute them without touching the user's real keyring.
// present/remove resolve to true (present / removed), false (confirmed absent),
// or undefined (no usable keyring, so the item is neither confirmed absent nor
// removed). A lookup answer is only the presence of non-empty stdout: the
// secret itself is dropped immediately and never cached, logged or persisted.
export function createSecretService(run: (args: string[]) => Promise<string>, platform: NodeJS.Platform = process.platform) {
  const lookupOne = async (username: string): Promise<boolean | undefined> => {
    try {
      const stdout = await run(lookupArgs(username));
      return stdout.trim().length > 0;
    } catch (error) {
      const failure = execFailure(error);
      if (failure && (terminated(failure) || serviceUnavailable(failure))) return undefined;
      if (failure?.code === 1) return false;
      throw new Error(INSPECT_FAILURE);
    }
  };
  const present = async (): Promise<boolean | undefined> => {
    let result: boolean | undefined = false;
    for (const username of USERNAMES) {
      const found = await lookupOne(username);
      if (found === true) return true;
      if (found === undefined) result = undefined;
    }
    return result;
  };
  const removeOne = async (username: string): Promise<boolean | undefined> => {
    try {
      await run(clearArgs(username));
      return true;
    } catch (error) {
      const failure = execFailure(error);
      // `clear` exits 1 when there is nothing to delete; any other exit status
      // is an unexpected failure. An unreachable keyring is never reported as
      // removed, and a failed or unconfirmed clear is never reported as
      // success.
      if (failure?.code === 1) return serviceUnavailable(failure) ? undefined : false;
      if (failure && (terminated(failure) || serviceUnavailable(failure))) return undefined;
      throw new Error(REMOVE_FAILURE);
    }
  };
  const remove = async (): Promise<boolean | undefined> => {
    let result: boolean | undefined = false;
    for (const username of USERNAMES) {
      const removed = await removeOne(username);
      if (removed === undefined) return undefined;
      if (removed) result = true;
    }
    return result;
  };
  const accountEmailOf = async (): Promise<string | undefined> => {
    for (const username of USERNAMES) {
      try {
        const email = extractEmailFromKeyringPayload(await run(lookupArgs(username)));
        if (email) return email;
      } catch { /* try the next account */ }
    }
    return undefined;
  };
  return {
    applicable: platform === "linux",
    present: (): Promise<boolean | undefined> => platform === "linux" ? present() : Promise.resolve(undefined),
    accountEmail: async (): Promise<string | undefined> => {
      if (platform !== "linux") return undefined;
      return accountEmailOf();
    },
    remove: (): Promise<boolean | undefined> => platform === "linux" ? remove() : Promise.resolve(undefined),
  };
}
