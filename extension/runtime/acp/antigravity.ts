import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveManagedAgyCli, verifyManagedAgyCliSync } from "../agy-cli.ts";
import { AntigravityAcpError } from "./errors.ts";
import { usableApiKey } from "../constants.ts";

const CLI_TOKEN_FILE = "antigravity-oauth-token";
const UNIFIED_CLI_TOKEN_FILE = "antigravity-oauth-token-unified";
const UNIFIED_CLI_SESSION_FILE = "antigravity-oauth-token-unified-session";

export interface AntigravityLaunch {
	command: string;
	args: string[];
	source: "env" | "user-bin" | "managed" | "managed-acp" | "path";
}

export function resolveAntigravityAcpLaunch(): AntigravityLaunch {
	const env = process.env.AGY_ACP_BIN?.trim();
	if (env) {
		const command = expandHome(env);
		if (executable(command)) return directOrWrapper(command, "env");
	}

	// The manifest-managed agy CLI is the primary managed runtime; the legacy
	// .par stays available as a fallback.
	const managedCli = resolveManagedAgyCli();
	if (managedCli && verifyManagedAgyCliSync(managedCli)) {
		return {
			command: managedCli.binary,
			args: ["acp", "--app_data_dir=antigravity-acp"],
			source: "managed",
		};
	}

	// Prefer the provider's verified active release over ambient executables.
	// AGY_ACP_BIN remains the explicit opt-out for user-managed installations.
	const managedRoot = path.join(os.homedir(), ".local", "opt", "agy-acp", "current");
	for (const name of process.platform === "win32" ? ["agy_acp_server.exe"] : ["agy_acp_server.par", "agy_acp_server.exe"]) {
		const managed = path.join(managedRoot, name);
		if (executable(managed)) return directOrWrapper(managed, "managed-acp");
	}

	const executableName = process.platform === "win32" ? "agy_acp_server.exe" : "agy_acp_server.par";
	const userBin = path.join(os.homedir(), ".local", "bin", executableName);
	if (executable(userBin)) return directOrWrapper(userBin, "user-bin");

	for (const directory of (process.env.PATH ?? process.env.Path ?? "").split(path.delimiter)) {
		if (!directory) continue;
		const candidate = path.resolve(directory, executableName);
		if (executable(candidate)) return directOrWrapper(candidate, "path");
	}

	throw new AntigravityAcpError(
		"spawn",
		"Google Antigravity ACP server is not installed. Install/enable agy ACP or set AGY_ACP_BIN.",
	);
}

export type AntigravityAuthStatus =
	| "api-key-env"
	| "oauth-refreshable"
	/** gcloud Application Default Credentials plus a configured GCP project
	 * (`agy` "agent-platform" / Vertex login). The server signs in with ADC. */
	| "gcp-adc"
	| "configured-not-authenticated"
	| "corrupt"
	| "missing";

/** Adapter-owned marker recording a logout the server's own stores cannot
 * express: it stops the CLI token sync from copying a personal login back into
 * this ACP tree and keeps auth inspection logged out until a fresh login. */
export const ANTIGRAVITY_LOGOUT_MARKER = "logged-out";

export interface AntigravityAuthHealth {
	status: AntigravityAuthStatus;
	authType?: string;
	tokenFile: boolean;
	settingsFile: boolean;
}

/** Resolves `<home>/antigravity-acp` for the given environment: `<home>` is
 * `$GEMINI_HOME` when set and non-empty, otherwise `<HOME>/.gemini`. The server
 * relocates its whole tree -- including `acp_token.json` -- under an explicit
 * `GEMINI_HOME` (an embedding host may set it per workspace), and a child
 * process can run with a different `HOME`/`GEMINI_HOME` than the one that
 * spawned it, so credential inspection must pass the child's environment. */
export function resolveAntigravityAcpDirectory(env: NodeJS.ProcessEnv = process.env): string {
	const home = effectiveHome(env);
	const geminiHome = env.GEMINI_HOME?.trim();
	const base = geminiHome ? expandHome(geminiHome, home) : path.join(home, ".gemini");
	return path.join(base, "antigravity-acp");
}

/** The agy CLI's own token file. It follows the same home rules as the ACP tree
 * so an explicit `GEMINI_HOME` never mixes the isolated tree with the real
 * user's CLI login. */
export function resolveAntigravityCliTokenPath(env: NodeJS.ProcessEnv = process.env): string {
	const home = effectiveHome(env);
	const geminiHome = env.GEMINI_HOME?.trim();
	const base = geminiHome ? expandHome(geminiHome, home) : path.join(home, ".gemini");
	return path.join(base, "antigravity-cli", "antigravity-oauth-token");
}

/** The CLI file token store under an isolated account HOME. `agy login`
 * resolves this path from HOME rather than GEMINI_HOME. */
export function resolveAntigravityAccountCliTokenPath(geminiHome: string): string {
	return path.join(geminiHome, ".gemini", "antigravity-cli", "antigravity-oauth-token");
}

/** The CLI token file the current agy CLI selects. A unified login writes
 * `antigravity-oauth-token-unified` plus an empty session marker; the CLI reads
 * the unified file only while that marker is a regular file. */
export function resolveActiveAntigravityCliTokenPath(cliDirectory: string): string {
	return regularFile(path.join(cliDirectory, UNIFIED_CLI_SESSION_FILE))
		? path.join(cliDirectory, UNIFIED_CLI_TOKEN_FILE)
		: path.join(cliDirectory, CLI_TOKEN_FILE);
}

export function resolveAntigravityCliTokenSource(env: NodeJS.ProcessEnv = process.env): string {
	return resolveActiveAntigravityCliTokenPath(path.dirname(resolveAntigravityCliTokenPath(env)));
}

export function resolveAntigravityAccountCliTokenSource(geminiHome: string): string {
	return resolveActiveAntigravityCliTokenPath(path.dirname(resolveAntigravityAccountCliTokenPath(geminiHome)));
}

/** The ACP app-data directory agy 1.6+ resolves from an isolated account HOME. */
export function resolveAntigravityAccountAcpDirectory(geminiHome: string): string {
	return path.join(geminiHome, ".gemini", "antigravity-acp");
}

export function isAntigravityLoggedOut(directory = resolveAntigravityAcpDirectory()): boolean {
	return regularFile(path.join(directory, ANTIGRAVITY_LOGOUT_MARKER));
}

export function markAntigravityLoggedOut(directory = resolveAntigravityAcpDirectory()): void {
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	fs.writeFileSync(
		path.join(directory, ANTIGRAVITY_LOGOUT_MARKER),
		`${JSON.stringify({ loggedOutAt: new Date().toISOString() })}\n`,
		{ mode: 0o600 },
	);
}

export function clearAntigravityLogoutMarker(directory = resolveAntigravityAcpDirectory()): void {
	fs.rmSync(path.join(directory, ANTIGRAVITY_LOGOUT_MARKER), { force: true });
}

/** The agy CLI nests its refresh token under `token` in
 * `antigravity-oauth-token`. A malformed or incomplete file is not a login. */
function cliTokenRefreshToken(file: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!parsed || typeof parsed !== "object" || !("token" in parsed)) return undefined;
		const token = parsed.token;
		if (!token || typeof token !== "object" || !("refresh_token" in token)) return undefined;
		const refreshToken = token.refresh_token;
		return typeof refreshToken === "string" && refreshToken.length > 0 ? refreshToken : undefined;
	} catch {
		return undefined;
	}
}

/** Structural local health only. A network probe is required to call an OAuth
 * token valid; secret values are never returned or logged. `env` is the
 * environment whose credentials are inspected, not necessarily this process's.
 *
 * Two file stores can hold a login in this directory: `acp_token.json` (the
 * legacy managed runtime) and `antigravity-oauth-token` (the agy CLI, and the
 * native managed runtime it became). The CLI file is only consulted when the
 * legacy file is absent. */
export function inspectAntigravityAuth(
	directory = resolveAntigravityAcpDirectory(),
	env: NodeJS.ProcessEnv = process.env,
): AntigravityAuthHealth {
	const tokenPath = path.join(directory, "acp_token.json");
	const cliTokenPath = path.join(directory, "antigravity-oauth-token");
	const settingsPath = path.join(directory, "settings.json");
	const tokenFile = regularFile(tokenPath);
	const cliTokenFile = regularFile(cliTokenPath);
	const settingsFile = regularFile(settingsPath);
	let authType: string | undefined;
	let settingsCorrupt = false;
	if (settingsFile) {
		try {
			const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
				auth?: { type?: unknown };
			};
			if (typeof settings.auth?.type === "string") authType = settings.auth.type;
		} catch {
			settingsCorrupt = true;
		}
	}
	if (usableApiKey(env.GEMINI_API_KEY)) return { status: "api-key-env", authType: "gemini-api-key", tokenFile, settingsFile };
	// A recorded logout survives restarts and cannot be undone by a later CLI
	// token sync. Without a token file it reports the logged-out state instead of
	// the settings file's stale auth choice; a token stored by a real login
	// (including one this adapter never observed) is inspected normally.
	if (!tokenFile && !cliTokenFile && isAntigravityLoggedOut(directory)) return { status: "missing", tokenFile, settingsFile };
	if (tokenFile) {
		try {
			const token = JSON.parse(fs.readFileSync(tokenPath, "utf8")) as { refresh_token?: unknown };
			if (typeof token.refresh_token === "string" && token.refresh_token.length > 0) {
				return { status: "oauth-refreshable", authType: authType ?? "oauth-personal", tokenFile, settingsFile };
			}
			return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
		} catch {
			return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
		}
	}
	if (cliTokenFile) {
		if (cliTokenRefreshToken(cliTokenPath)) {
			return { status: "oauth-refreshable", authType: authType ?? "oauth-personal", tokenFile, settingsFile };
		}
		return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
	}
	if (!settingsCorrupt && gcpAdcAvailable(settingsPath, env)) {
		return { status: "gcp-adc", authType: authType ?? "agent-platform", tokenFile, settingsFile };
	}
	if (settingsCorrupt) return { status: "corrupt", ...(authType ? { authType } : {}), tokenFile, settingsFile };
	if (authType) return { status: "configured-not-authenticated", authType, tokenFile, settingsFile };
	return { status: "missing", tokenFile, settingsFile };
}

export type AntigravityCliQuotaAuth = "api-key-env" | "cli-oauth" | "gcp-adc" | "none";

function settingsJsonCorrupt(settingsPath: string): boolean {
	if (!regularFile(settingsPath)) return false;
	try {
		JSON.parse(fs.readFileSync(settingsPath, "utf8"));
		return false;
	} catch {
		return true;
	}
}

export function inspectAntigravityCliQuotaAuth(
	geminiHome: string,
	env: NodeJS.ProcessEnv = process.env,
): AntigravityCliQuotaAuth {
	if (usableApiKey(env.GEMINI_API_KEY)) return "api-key-env";
	const acpDirs = [resolveAntigravityAccountAcpDirectory(geminiHome), path.join(geminiHome, "antigravity-acp")];
	if (acpDirs.some(directory => isAntigravityLoggedOut(directory))) return "none";
	let corrupt = false;
	for (const directory of acpDirs) {
		const tokenPath = path.join(directory, CLI_TOKEN_FILE);
		if (!regularFile(tokenPath)) continue;
		if (cliTokenRefreshToken(tokenPath)) return "cli-oauth";
		corrupt = true;
	}
	if (corrupt) return "none";
	for (const directory of acpDirs) {
		if (settingsJsonCorrupt(path.join(directory, "settings.json"))) return "none";
	}
	for (const directory of acpDirs) {
		if (gcpAdcAvailable(path.join(directory, "settings.json"), env)) return "gcp-adc";
	}
	return "none";
}

export function hasAntigravityAuth(): boolean {
	const status = inspectAntigravityAuth().status;
	return status === "api-key-env" || status === "oauth-refreshable" || status === "gcp-adc";
}

/** The directory that holds gcloud's `application_default_credentials.json`. */
export function gcloudConfigDir(env: NodeJS.ProcessEnv, home = effectiveHome(env)): string {
	return env.CLOUDSDK_CONFIG?.trim()
		|| (process.platform === "win32" && env.APPDATA ? path.join(env.APPDATA, "gcloud") : path.join(home, ".config", "gcloud"));
}

/** True when the ACP tree configures a GCP project (or `GOOGLE_CLOUD_PROJECT`
 * is set) and gcloud Application Default Credentials exist on disk. Only file
 * presence is checked; the server validates the credential itself. */
function gcpAdcAvailable(settingsPath: string, env: NodeJS.ProcessEnv): boolean {
	let project = env.GOOGLE_CLOUD_PROJECT?.trim();
	try {
		const configured = (JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { gcp?: { project?: unknown } } | null)?.gcp?.project;
		if (typeof configured === "string" && configured.trim()) project = configured.trim();
	} catch {
		// No settings file: only the environment can name a project.
	}
	if (!project) return false;
	const explicit = env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
	if (explicit) return regularFile(expandHome(explicit, effectiveHome(env)));
	return regularFile(path.join(gcloudConfigDir(env), "application_default_credentials.json"));
}

/** Local logout. Google currently advertises logout as an agent command rather
 * than an ACP SDK RPC, so this removes the local refresh token and auth choice.
 * The marker goes first: a logout that cannot be recorded leaves the credentials
 * untouched instead of letting the next token sync restore the login. */
export function clearAntigravityCredentials(
	directory = resolveAntigravityAcpDirectory(),
): void {
	markAntigravityLoggedOut(directory);
	fs.rmSync(path.join(directory, "acp_token.json"), { force: true });
	fs.rmSync(path.join(directory, "antigravity-oauth-token"), { force: true });
	const settingsPath = path.join(directory, "settings.json");
	let parsed: unknown;
	try { parsed = JSON.parse(fs.readFileSync(settingsPath, "utf8")); } catch { return; }
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const settings = parsed as Record<string, unknown>;
	delete settings.auth;
	const temporary = `${settingsPath}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
		fs.renameSync(temporary, settingsPath);
	} catch {
		// Keep the original settings file when the atomic update fails.
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

function clearCliTokenFiles(cliDirectory: string): void {
	for (const name of [CLI_TOKEN_FILE, UNIFIED_CLI_TOKEN_FILE, UNIFIED_CLI_SESSION_FILE]) {
		fs.rmSync(path.join(cliDirectory, name), { force: true });
	}
}

/** Remove both the adapter's account profile store and the stores agy 1.6+
 * resolves from the isolated account HOME. Local logout uses this for profiles
 * and accounts; it never touches the legacy global stores. */
export function clearAntigravityAccountCredentials(geminiHome: string): void {
	clearAntigravityCredentials(path.join(geminiHome, "antigravity-acp"));
	const cliAcp = resolveAntigravityAccountAcpDirectory(geminiHome);
	clearAntigravityCredentials(cliAcp);
	fs.rmSync(path.join(cliAcp, ANTIGRAVITY_LOGOUT_MARKER), { force: true });
	clearCliTokenFiles(path.dirname(resolveAntigravityAccountCliTokenPath(geminiHome)));
}

/** Legacy global cleanup for an explicit `logout --global`: remove the ACP tree
 * resolved from `env` and the agy CLI token file. Profile and account homes are
 * separate and stay intact; local logout never calls this. */
export function clearAntigravityLegacyGlobalCredentials(env: NodeJS.ProcessEnv = process.env): void {
	clearAntigravityCredentials(resolveAntigravityAcpDirectory(env));
	clearCliTokenFiles(path.dirname(resolveAntigravityCliTokenPath(env)));
}

function directOrWrapper(command: string, source: AntigravityLaunch["source"]): AntigravityLaunch {
	let fd: number | undefined;
	try {
		fd = fs.openSync(command, "r");
		const bytes = Buffer.alloc(64);
		const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
		if (bytes.subarray(0, count).toString("utf8").startsWith("#!")) {
			return { command, args: [], source };
		}
	} catch {
		// Native executable; use the server's required empty uid argument.
	} finally {
		if (fd !== undefined) {
			try { fs.closeSync(fd); } catch { /* The descriptor is already gone. */ }
		}
	}
	return { command, args: process.platform === "linux" ? ["--uid="] : [], source };
}

function executable(file: string): boolean {
	try {
		fs.accessSync(file, fs.constants.X_OK);
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

function regularFile(file: string): boolean {
	try {
		return fs.statSync(file).isFile();
	} catch {
		return false;
	}
}

/** The home directory a child resolves `~` and the default store against. */
function effectiveHome(env: NodeJS.ProcessEnv): string {
	return env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
}

function expandHome(file: string, home = os.homedir()): string {
	return file === "~" || file.startsWith("~/") || file.startsWith("~\\")
		? path.join(home, file.slice(2))
		: file;
}

export function resolveAntigravityAccountsRoot(stateDir: string): string {
	return path.join(stateDir, "accounts");
}

export function resolveAntigravityAccountGeminiHome(stateDir: string, accountId: string): string {
	return path.join(resolveAntigravityAccountsRoot(stateDir), accountId);
}

export function accountEmailFromTokenJson(raw: string): string | undefined {
	try {
		const parsed = JSON.parse(raw) as { id_token?: unknown; id_token_email?: unknown } | null;
		if (!parsed || typeof parsed !== "object") return undefined;
		if (typeof parsed.id_token === "string" && parsed.id_token.includes(".")) {
			const claims = JSON.parse(
				Buffer.from(parsed.id_token.split(".")[1]!, "base64url").toString("utf8"),
			) as { email?: unknown };
			if (typeof claims.email === "string" && claims.email.includes("@")) return claims.email;
		}
		if (typeof parsed.id_token_email === "string" && parsed.id_token_email.includes("@")) return parsed.id_token_email;
	} catch { /* no usable identity */ }
	return undefined;
}

export function inspectAccountEmail(geminiHome: string): string | undefined {
	const acpDir = path.join(geminiHome, "antigravity-acp");
	const files = [
		path.join(acpDir, "acp_token.json"),
		path.join(acpDir, "antigravity-oauth-token"),
		path.join(resolveAntigravityAccountAcpDirectory(geminiHome), "antigravity-oauth-token"),
		resolveAntigravityAccountCliTokenSource(geminiHome),
	];
	for (const file of files) {
		try {
			const email = accountEmailFromTokenJson(fs.readFileSync(file, "utf8"));
			if (email) return email;
		} catch { /* token file absent */ }
	}
	return undefined;
}
