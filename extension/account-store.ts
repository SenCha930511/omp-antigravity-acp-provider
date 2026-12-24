import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	clearAntigravityLogoutMarker,
	inspectAccountEmail,
	inspectAntigravityAuth,
	isAntigravityLoggedOut,
	resolveActiveAntigravityCliTokenPath,
	resolveAntigravityAccountAcpDirectory,
	resolveAntigravityAccountGeminiHome,
	type AntigravityAuthHealth,
} from "./runtime/acp/antigravity.ts";

function sameDirectory(a: string, b: string): boolean {
	if (path.resolve(a) === path.resolve(b)) return true;
	try {
		return fs.realpathSync(a) === fs.realpathSync(b);
	} catch {
		return false;
	}
}

function moveDirectorySafe(from: string, to: string): boolean {
	if (!fs.existsSync(to)) {
		try {
			fs.renameSync(from, to);
			return true;
		} catch {
			const temporary = `${to}.${randomUUID()}.tmp`;
			try {
				fs.cpSync(from, temporary, { recursive: true });
				fs.renameSync(temporary, to);
				try { fs.rmSync(from, { recursive: true, force: true }); } catch {}
				return true;
			} catch {
				try { fs.rmSync(temporary, { recursive: true, force: true }); } catch {}
				return false;
			}
		}
	}
	const temporary = `${to}.${randomUUID()}.tmp`;
	const backup = `${to}.${randomUUID()}.bak`;
	try {
		fs.cpSync(from, temporary, { recursive: true });
		fs.renameSync(to, backup);
		try {
			fs.renameSync(temporary, to);
		} catch {
			try { fs.renameSync(backup, to); } catch {}
			return false;
		}
		try { fs.rmSync(backup, { recursive: true, force: true }); } catch {}
		try { fs.rmSync(from, { recursive: true, force: true }); } catch {}
		return true;
	} catch {
		return false;
	} finally {
		try { fs.rmSync(temporary, { recursive: true, force: true }); } catch {}
	}
}

export type LegacyPrimaryMigrationResult = "profile-present" | "migrated" | "logged-out" | "none";

const MAX_LEGACY_PROFILE_FILE_BYTES = 1024 * 1024;
const PRIMARY_MIGRATION_FILE = ".legacy-primary-migration.json";

type PrimaryMigrationState = "in-progress" | "complete" | undefined;

function readPrimaryMigrationState(profileHome: string): PrimaryMigrationState {
	try {
		const parsed = JSON.parse(fs.readFileSync(path.join(profileHome, PRIMARY_MIGRATION_FILE), "utf8")) as { status?: unknown } | null;
		return parsed?.status === "in-progress" || parsed?.status === "complete" ? parsed.status : undefined;
	} catch {
		return undefined;
	}
}

function writePrimaryMigrationState(profileHome: string, status: Exclude<PrimaryMigrationState, undefined>): void {
	fs.mkdirSync(profileHome, { recursive: true, mode: 0o700 });
	writeFileAtomic(path.join(profileHome, PRIMARY_MIGRATION_FILE), JSON.stringify({ status, updatedAt: new Date().toISOString() }) + "\n");
}

function clearPrimaryMigrationState(profileHome: string): void {
	try { fs.rmSync(path.join(profileHome, PRIMARY_MIGRATION_FILE), { force: true }); } catch { /* Best effort. */ }
}

function readBoundedFile(file: string, maxBytes = MAX_LEGACY_PROFILE_FILE_BYTES): Buffer | undefined {
	try {
		const stat = fs.statSync(file);
		if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return undefined;
		const bytes = fs.readFileSync(file);
		return bytes.length > 0 && bytes.length <= maxBytes ? bytes : undefined;
	} catch {
		return undefined;
	}
}

function refreshableTokenJson(bytes: Buffer, shape: "cli" | "acp" | "either"): boolean {
	try {
		const parsed: unknown = JSON.parse(bytes.toString("utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const record = parsed as Record<string, unknown>;
		const direct = typeof record.refresh_token === "string" && record.refresh_token.length > 0;
		const token = record.token;
		const nested = Boolean(token) && typeof token === "object" && !Array.isArray(token)
			&& typeof (token as Record<string, unknown>).refresh_token === "string"
			&& ((token as Record<string, unknown>).refresh_token as string).length > 0;
		if (shape === "cli") return nested;
		if (shape === "acp") return direct;
		return direct || nested;
	} catch {
		return false;
	}
}

function readRefreshableToken(file: string, shape: "cli" | "acp" | "either"): Buffer | undefined {
	const bytes = readBoundedFile(file);
	return bytes && refreshableTokenJson(bytes, shape) ? bytes : undefined;
}

function mtimeMs(file: string): number {
	try {
		return fs.statSync(file).mtimeMs;
	} catch {
		return 0;
	}
}

function readGcpSettings(file: string): Buffer | undefined {
	const bytes = readBoundedFile(file);
	if (!bytes) return undefined;
	try {
		const parsed: unknown = JSON.parse(bytes.toString("utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const gcp = (parsed as Record<string, unknown>).gcp;
		if (!gcp || typeof gcp !== "object" || Array.isArray(gcp)) return undefined;
		const project = (gcp as Record<string, unknown>).project;
		return typeof project === "string" && project.trim() ? bytes : undefined;
	} catch {
		return undefined;
	}
}

function writeFileAtomic(target: string, contents: Buffer | string): void {
	const directory = path.dirname(target);
	fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
	try { fs.chmodSync(directory, 0o700); } catch { /* Best effort on platforms without POSIX modes. */ }
	const temporary = `${target}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temporary, contents, { mode: 0o600 });
		fs.renameSync(temporary, target);
	} finally {
		fs.rmSync(temporary, { force: true });
	}
}

export function legacyGlobalFileLoginPresent(legacyGeminiHome: string, env: NodeJS.ProcessEnv = process.env): boolean {
	const fileEnv = { ...env };
	delete fileEnv.GEMINI_API_KEY;
	const status = inspectAntigravityAuth(path.join(legacyGeminiHome, "antigravity-acp"), fileEnv).status;
	if (status === "oauth-refreshable" || status === "gcp-adc") return true;
	return readRefreshableToken(resolveActiveAntigravityCliTokenPath(path.join(legacyGeminiHome, "antigravity-cli")), "cli") !== undefined;
}

export interface AccountRecord {
	readonly id: string;
	label?: string;
	quotaExhaustedUntil?: number;
	lastUsedAt?: number;
}

export type AccountSelectorStrategy = "fill-first" | "round-robin" | "least-recently-used";

export interface AccountStoreConfig {
	readonly selector?: AccountSelectorStrategy;
	readonly cooldownMs?: number;
	readonly accounts: readonly AccountRecord[];
}

export const DEFAULT_SELECTOR_STRATEGY: AccountSelectorStrategy = "round-robin";
export const DEFAULT_COOLDOWN_MS = 30 * 60_000;

function isSelectorStrategy(value: unknown): value is AccountSelectorStrategy {
	return value === "fill-first" || value === "round-robin" || value === "least-recently-used";
}

export function accountIdForEmail(email: string): string {
	return createHash("sha256").update(email.trim().toLowerCase()).digest("hex").slice(0, 16);
}

export function normalizeAccountId(raw: string): string {
	const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
	return cleaned === "primary" ? "" : cleaned;
}

export function isSafeAccountId(raw: string): boolean {
	const id = normalizeAccountId(raw);
	return id.length > 0 && id === raw && !raw.includes("/") && !raw.includes("\\") && raw !== "." && raw !== ".." && !path.isAbsolute(raw);
}

export function isAccountSelectorStrategy(value: unknown): value is AccountSelectorStrategy {
	return isSelectorStrategy(value);
}

export interface AccountStoreOptions {
	readonly now?: () => number;
	readonly legacyGeminiHome?: string;
	readonly legacyEnv?: NodeJS.ProcessEnv;
}

export class AccountStore {
	readonly accountsRoot: string;
	private readonly configPath: string;
	private readonly now: () => number;
	private readonly deletedIds = new Set<string>();
	private baseSnapshot: AccountStoreConfig & { accounts: AccountRecord[] } | undefined;

	private readonly legacyGeminiHome: string;
	private readonly legacyEnv: NodeJS.ProcessEnv;

	constructor(stateDir: string, options: AccountStoreOptions = {}) {
		this.accountsRoot = path.join(stateDir, "accounts");
		this.configPath = path.join(stateDir, "config.json");
		this.now = options.now ?? Date.now;
		this.legacyEnv = options.legacyEnv ?? process.env;
		this.legacyGeminiHome = options.legacyGeminiHome ?? legacyGeminiHomeFromEnv(this.legacyEnv);
	}

	homeOf(id: string): string {
		if (!isSafeAccountId(id)) throw new Error("Invalid account id: " + id);
		return resolveAntigravityAccountGeminiHome(path.dirname(this.accountsRoot), id);
	}

	legacyGlobalHome(): string {
		return this.legacyGeminiHome;
	}

	primaryProfileHome(): string {
		return path.join(path.dirname(this.accountsRoot), "profiles", "primary");
	}

	primaryProfileEnv(baseEnv: NodeJS.ProcessEnv = this.legacyEnv): NodeJS.ProcessEnv {
		return {
			...baseEnv,
			GEMINI_HOME: this.primaryProfileHome(),
			AGY_ACP_FORCE_FILE_STORAGE: "1",
		};
	}

	legacyFileLoginPresent(): boolean {
		return legacyGlobalFileLoginPresent(this.legacyGlobalHome(), this.legacyEnv);
	}

	migrateLegacyPrimaryLogin(): LegacyPrimaryMigrationResult {
		const profileHome = this.primaryProfileHome();
		const acpDirs = [
			path.join(profileHome, "antigravity-acp"),
			resolveAntigravityAccountAcpDirectory(profileHome),
		];
		const loggedOut = () => acpDirs.some(directory => isAntigravityLoggedOut(directory));
		const state = readPrimaryMigrationState(profileHome);
		if (loggedOut()) {
			if (state === "in-progress") clearPrimaryMigrationState(profileHome);
			return "logged-out";
		}

		const fileEnv = { ...this.primaryProfileEnv() };
		delete fileEnv.GEMINI_API_KEY;
		const profileReady = acpDirs.some(directory => {
			const status = inspectAntigravityAuth(directory, fileEnv).status;
			return status === "oauth-refreshable" || status === "gcp-adc";
		});
		if (state === "complete") return profileReady ? "profile-present" : "none";
		if (profileReady && state !== "in-progress") return "profile-present";

		const legacyHome = this.legacyGlobalHome();
		const writes: Array<{ target: string; contents: Buffer }> = [];
		const legacyCliPath = resolveActiveAntigravityCliTokenPath(path.join(legacyHome, "antigravity-cli"));
		const legacyAcpCliPath = path.join(legacyHome, "antigravity-acp", "antigravity-oauth-token");
		const cliToken = readRefreshableToken(legacyCliPath, "cli");
		const acpCliToken = readRefreshableToken(legacyAcpCliPath, "either");
		if (cliToken) {
			writes.push({ target: resolveActiveAntigravityCliTokenPath(path.join(profileHome, ".gemini", "antigravity-cli")), contents: cliToken });
		}
		const oauthToken = cliToken && acpCliToken
			? (mtimeMs(legacyAcpCliPath) > mtimeMs(legacyCliPath) ? acpCliToken : cliToken)
			: cliToken ?? acpCliToken;
		if (oauthToken) {
			for (const directory of acpDirs) {
				writes.push({ target: path.join(directory, "antigravity-oauth-token"), contents: oauthToken });
			}
		}
		const acpToken = readRefreshableToken(path.join(legacyHome, "antigravity-acp", "acp_token.json"), "acp");
		if (acpToken) {
			for (const directory of acpDirs) {
				writes.push({ target: path.join(directory, "acp_token.json"), contents: acpToken });
			}
		}
		const gcpSettings = readGcpSettings(path.join(legacyHome, "antigravity-acp", "settings.json"));
		if (gcpSettings) {
			for (const directory of acpDirs) {
				writes.push({ target: path.join(directory, "settings.json"), contents: gcpSettings });
			}
		}
		if (writes.length === 0 && state !== "in-progress") return "none";

		// Only fill missing targets. A previous migration or a newer profile
		// login keeps its files, so resuming after a crash never overwrites it.
		const pending = writes.filter(({ target }) => !fs.existsSync(target));
		if (pending.length === 0 && state !== "in-progress") return "none";

		writePrimaryMigrationState(profileHome, "in-progress");
		const written: string[] = [];
		const removeWritten = () => {
			for (const target of written) {
				try { fs.rmSync(target, { force: true }); } catch { /* Best effort. */ }
			}
			written.length = 0;
		};
		let migrated = false;
		for (const { target, contents } of pending) {
			if (loggedOut()) {
				removeWritten();
				clearPrimaryMigrationState(profileHome);
				return "logged-out";
			}
			writeFileAtomic(target, contents);
			written.push(target);
			migrated = true;
			if (loggedOut()) {
				removeWritten();
				clearPrimaryMigrationState(profileHome);
				return "logged-out";
			}
		}
		if (loggedOut()) {
			removeWritten();
			clearPrimaryMigrationState(profileHome);
			return "logged-out";
		}
		writePrimaryMigrationState(profileHome, "complete");
		return migrated || state === "in-progress" ? "migrated" : "profile-present";
	}

	parsed(): AccountStoreConfig & { accounts: AccountRecord[] } {
		return this.readParsedFresh();
	}

	captureBase(): void {
		this.baseSnapshot = this.readParsedFresh();
	}

	private readParsedFresh(): AccountStoreConfig & { accounts: AccountRecord[] } {
		let accounts: AccountRecord[] = [];
		let selector: AccountSelectorStrategy | undefined;
		let cooldownMs: number | undefined;
		let raw: string;
		try {
			raw = fs.readFileSync(this.configPath, "utf8");
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
				return { selector: undefined, cooldownMs: undefined, accounts: [] };
			}
			throw new Error("Failed to read the Antigravity account registry", { cause: error });
		}
		try {
			const parsed = JSON.parse(raw) as {
				accounts?: unknown;
				selector?: unknown;
				cooldownMs?: unknown;
			};
			if (Array.isArray(parsed.accounts)) {
				accounts = parsed.accounts
					.filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === "object" && !Array.isArray(entry))
					.flatMap((entry) => {
						if (typeof entry.id !== "string") return [];
						const id = normalizeAccountId(entry.id);
						if (!id) return [];
						return [{
							id,
							...(typeof entry.label === "string" && entry.label.trim() ? { label: entry.label } : {}),
							...(typeof entry.quotaExhaustedUntil === "number" ? { quotaExhaustedUntil: entry.quotaExhaustedUntil } : {}),
							...(typeof entry.lastUsedAt === "number" ? { lastUsedAt: entry.lastUsedAt } : {}),
						}];
					});
			}
			if (isSelectorStrategy(parsed.selector)) selector = parsed.selector;
			if (typeof parsed.cooldownMs === "number" && Number.isFinite(parsed.cooldownMs) && parsed.cooldownMs >= 0) cooldownMs = parsed.cooldownMs;
		} catch (error) {
			throw new Error("Antigravity account registry config is corrupt", { cause: error });
		}
		return { selector, cooldownMs, accounts };
	}

	list(): AccountRecord[] {
		return this.parsed().accounts.map((account) => ({ ...account }));
	}

	selector(): AccountSelectorStrategy {
		return this.parsed().selector ?? DEFAULT_SELECTOR_STRATEGY;
	}

	cooldownMs(): number {
		return this.parsed().cooldownMs ?? DEFAULT_COOLDOWN_MS;
	}

	get(id: string): AccountRecord | undefined {
		const found = this.list().find((account) => account.id === id);
		return found ? { ...found } : undefined;
	}

	register(id: string, label?: string): AccountRecord {
		this.captureBase();
		this.deletedIds.delete(id);
		if (!isSafeAccountId(id)) throw new Error("Invalid account id: " + id);
		const parsed = this.parsed();
		const existing = parsed.accounts.find((account) => account.id === id);
		if (existing) {
			if (label && existing.label !== label) {
				existing.label = label;
				this.save(parsed);
			}
			return { ...existing };
		}
		const record: AccountRecord = { id, ...(label ? { label } : {}) };
		this.save({ ...parsed, accounts: [...parsed.accounts, record] });
		return record;
	}

	remove(id: string): boolean {
		this.captureBase();
		const parsed = this.parsed();
		if (!parsed.accounts.some((account) => account.id === id)) return false;
		this.deletedIds.add(id);
		this.save({ ...parsed, accounts: parsed.accounts.filter((account) => account.id !== id) });
		return true;
	}

	setLabel(id: string, label: string | undefined): AccountRecord | undefined {
		this.captureBase();
		const parsed = this.parsed();
		const record = parsed.accounts.find((account) => account.id === id);
		if (!record) return undefined;
		if (label === undefined) delete record.label;
		else record.label = label;
		this.save(parsed);
		return { ...record };
	}

	markQuotaExhausted(id: string, cooldownMs = this.cooldownMs()): void {
		this.captureBase();
		const parsed = this.parsed();
		const record = parsed.accounts.find((account) => account.id === id);
		if (!record) return;
		record.quotaExhaustedUntil = this.now() + cooldownMs;
		this.save(parsed);
	}

	markUsed(id: string): void {
		this.captureBase();
		const parsed = this.parsed();
		const record = parsed.accounts.find((account) => account.id === id);
		if (!record) return;
		record.lastUsedAt = this.now();
		this.save(parsed);
	}

	clearQuotaExhaustion(id: string): void {
		this.captureBase();
		const parsed = this.parsed();
		const record = parsed.accounts.find((account) => account.id === id);
		if (!record || record.quotaExhaustedUntil === undefined) return;
		delete record.quotaExhaustedUntil;
		this.save(parsed);
	}

	isCoolingDown(id: string): boolean {
		const record = this.get(id);
		return record?.quotaExhaustedUntil !== undefined && record.quotaExhaustedUntil > this.now();
	}

	selectAccount(excludeIds: readonly string[] = []): string | undefined {
		const parsed = this.parsed();
		const now = this.now();
		const excluded = new Set(excludeIds);
		const usable = parsed.accounts.filter(
			(account) => !excluded.has(account.id) && !(account.quotaExhaustedUntil !== undefined && account.quotaExhaustedUntil > now),
		);
		if (usable.length === 0) return undefined;
		const strategy = parsed.selector ?? DEFAULT_SELECTOR_STRATEGY;
		if (strategy === "fill-first") return usable[0]!.id;
		return [...usable].sort((a, b) => (a.lastUsedAt ?? 0) - (b.lastUsedAt ?? 0))[0]!.id;
	}

	registerFromHome(geminiHome: string, fallbackId?: string): AccountRecord | undefined {
		const email = inspectAccountEmail(geminiHome);
		const pendingId = fallbackId ? normalizeAccountId(fallbackId) : undefined;
		if (email) {
			const id = accountIdForEmail(email);
			const targetHome = this.homeOf(id);
			if (pendingId && pendingId !== id && !sameDirectory(geminiHome, targetHome)) {
				fs.mkdirSync(targetHome, { recursive: true, mode: 0o700 });
				let movedAll = true;
				for (const name of ["antigravity-acp", ".gemini"]) {
					const from = path.join(geminiHome, name);
					if (!fs.existsSync(from)) continue;
					const to = path.join(targetHome, name);
					if (!moveDirectorySafe(from, to)) movedAll = false;
				}
				if (movedAll) {
					try { clearAntigravityLogoutMarker(path.join(targetHome, "antigravity-acp")); } catch {}
					this.remove(pendingId);
				}
			}
			const record = this.register(id, email);
			this.clearQuotaExhaustion(id);
			return { ...record, label: email };
		}
		const id = pendingId ?? undefined;
		if (!id) return undefined;
		const record = this.register(id);
		this.clearQuotaExhaustion(id);
		return record;
	}

	emailOf(id: string): string | undefined {
		const record = this.get(id);
		return record?.label ?? inspectAccountEmail(this.homeOf(id));
	}

	healthOf(id: string): AntigravityAuthHealth {
		return inspectAntigravityAuth(path.join(this.homeOf(id), "antigravity-acp"), {
			...this.legacyEnv,
			GEMINI_HOME: this.homeOf(id),
			AGY_ACP_FORCE_FILE_STORAGE: "1",
		});
	}

	legacyHealth(): AntigravityAuthHealth {
		return inspectAntigravityAuth(path.join(this.legacyGlobalHome(), "antigravity-acp"), this.legacyEnv);
	}

	primaryHealth(): AntigravityAuthHealth {
		return inspectAntigravityAuth(path.join(this.primaryProfileHome(), "antigravity-acp"), this.primaryProfileEnv());
	}

	private save(config: AccountStoreConfig & { accounts: AccountRecord[] }): void {
		const target = this.configPath;
		const lockPath = target + ".lock";
		fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
		let lockFd: number | undefined;
		try {
			lockFd = fs.openSync(lockPath, "wx");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST" && this.clearStaleLock(lockPath)) {
				try { lockFd = fs.openSync(lockPath, "wx"); } catch (retryError) {
					throw new Error("Antigravity account registry is locked by another writer", { cause: retryError });
				}
			} else {
				throw new Error("Antigravity account registry is locked by another writer", { cause: error });
			}
		}
		try { fs.writeSync(lockFd!, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {}
		try { this.saveLocked(config); } finally {
			if (lockFd !== undefined) { try { fs.closeSync(lockFd); } catch {} try { fs.rmSync(lockPath, { force: true }); } catch {} }
		}
	}

	private clearStaleLock(lockPath: string): boolean {
		try {
			const stat = fs.statSync(lockPath);
			if (Date.now() - stat.mtimeMs > 30_000) {
				fs.rmSync(lockPath, { force: true });
				return true;
			}
			let pid: unknown;
			try { pid = (JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown }).pid; } catch {}
			if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 1) return false;
			try { process.kill(pid, 0); return false; }
			catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") return false; }
			fs.rmSync(lockPath, { force: true });
			return true;
		} catch {
			return false;
		}
	}

	private saveLocked(config: AccountStoreConfig & { accounts: AccountRecord[] }): void {
		const target = this.configPath;
		const fresh = this.readParsedFresh();
		const base = this.baseSnapshot ?? fresh;
		const baseById = new Map(base.accounts.map(a => [a.id, a] as const));
		const freshById = new Map(fresh.accounts.map(a => [a.id, a] as const));
		const intendedById = new Map(config.accounts.map(a => [a.id, a] as const));
		const mergedAccounts: AccountRecord[] = [];
		for (const f of fresh.accounts) {
			const intended = intendedById.get(f.id);
			const baseRec = baseById.get(f.id);
			if (this.deletedIds.has(f.id) && !intended) continue;
			if (intended && baseRec && JSON.stringify(intended) !== JSON.stringify(baseRec)) {
				const mergedRec: Record<string, unknown> = { ...(f as unknown as Record<string, unknown>) };
				for (const key of ["label", "quotaExhaustedUntil", "lastUsedAt"] as const) {
					const iv = (intended as unknown as Record<string, unknown>)[key];
					const bv = (baseRec as unknown as Record<string, unknown>)[key];
					if (JSON.stringify(iv) !== JSON.stringify(bv)) {
						if (iv === undefined) delete mergedRec[key];
						else mergedRec[key] = iv;
					}
				}
				mergedAccounts.push(mergedRec as unknown as AccountRecord);
			} else {
				mergedAccounts.push(f);
			}
		}
		for (const a of config.accounts) {
			if (!freshById.has(a.id) && !baseById.has(a.id) && !this.deletedIds.has(a.id)) mergedAccounts.push(a);
		}
		const selector = config.selector !== undefined && config.selector !== fresh.selector ? fresh.selector : (config.selector ?? fresh.selector);
		const cooldownMs = config.cooldownMs !== undefined && config.cooldownMs !== fresh.cooldownMs ? fresh.cooldownMs : (config.cooldownMs ?? fresh.cooldownMs);
		config = { ...config, accounts: mergedAccounts, selector, cooldownMs };
		fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
		const temporary = `${target}.${randomUUID()}.tmp`;
		try {
			const preserved = this.preserveConfig();
			const merged: Record<string, unknown> = {
				...preserved,
				accounts: config.accounts,
				...("selector" in preserved ? {} : (config.selector === undefined ? {} : { selector: config.selector })),
				...("cooldownMs" in preserved ? {} : (config.cooldownMs === undefined ? {} : { cooldownMs: config.cooldownMs })),
				...("selector" in preserved && config.selector !== undefined && config.selector !== preserved.selector ? { selector: preserved.selector } : {}),
				...("cooldownMs" in preserved && config.cooldownMs !== undefined && config.cooldownMs !== preserved.cooldownMs ? { cooldownMs: preserved.cooldownMs } : {}),
			};
			fs.writeFileSync(temporary, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
			fs.renameSync(temporary, target);
		} catch (error) {
			try { fs.rmSync(temporary, { force: true }); } catch {}
			throw new Error("Failed to persist the Antigravity account registry", { cause: error });
		}
	}

	private preserveConfig(): Record<string, unknown> {
		let raw: string;
		try {
			raw = fs.readFileSync(this.configPath, "utf8");
		} catch {
			return {};
		}
		try {
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? { ...parsed } : {};
		} catch (error) {
			try { fs.copyFileSync(this.configPath, this.configPath + ".corrupt-backup"); } catch {}
			throw new Error("Antigravity account registry config is corrupt; refusing to overwrite it", { cause: error });
		}
	}
}

export function legacyGeminiHomeFromEnv(env: NodeJS.ProcessEnv = process.env): string {
	const home = env.HOME?.trim() || env.USERPROFILE?.trim() || os.homedir();
	const geminiHome = env.GEMINI_HOME?.trim();
	if (geminiHome) {
		if (geminiHome === "~") {
		return path.join(home, ".gemini");
	}
	if (geminiHome.startsWith("~/") || geminiHome.startsWith("~\\")) {
			return path.join(home, geminiHome.slice(2));
		}
		return geminiHome;
	}
	return path.join(home, ".gemini");
}
