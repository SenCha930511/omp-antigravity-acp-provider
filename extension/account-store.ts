import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
	inspectAccountEmail,
	inspectAntigravityAuth,
	resolveAntigravityAccountGeminiHome,
	type AntigravityAuthHealth,
} from "./runtime/acp/antigravity.ts";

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

	primaryHome(): string {
		return this.legacyGeminiHome;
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
			if (pendingId && pendingId !== id && geminiHome !== targetHome) {
				fs.mkdirSync(path.dirname(targetHome), { recursive: true, mode: 0o700 });
				for (const name of ["antigravity-acp"]) {
					const from = path.join(geminiHome, name);
					const to = path.join(targetHome, name);
					try {
						fs.rmSync(to, { recursive: true, force: true });
						fs.renameSync(from, to);
					} catch {
						try { fs.cpSync(from, to, { recursive: true }); } catch {}
					}
				}
				if (pendingId) this.remove(pendingId);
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
			SSH_CONNECTION: this.legacyEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
		});
	}

	legacyHealth(): AntigravityAuthHealth {
		return inspectAntigravityAuth(path.join(this.primaryHome(), "antigravity-acp"), this.legacyEnv);
	}

	primaryHealth(): AntigravityAuthHealth {
		return this.legacyHealth();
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
