import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { inspectAccountEmail, inspectAntigravityAuth } from "./runtime/acp/antigravity.ts";
import type { AccountRecord } from "./account-store.ts";
import { AccountStore } from "./account-store.ts";

export function withAccountEnv(baseEnv: NodeJS.ProcessEnv, geminiHome: string): NodeJS.ProcessEnv {
	return {
		...baseEnv,
		GEMINI_HOME: geminiHome,
		AGY_ACP_FORCE_FILE_STORAGE: "1",
	};
}

/** Environment for `agy login` and isolated CLI quota probes: the CLI resolves
 * its token from HOME and its app-data tree from GEMINI_HOME, so both plus the
 * file-only stores are pinned. Health and inference keep the real HOME so GCP
 * ADC still resolves the user's gcloud config. */
export function isolatedLoginEnv(home: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return {
		...baseEnv,
		HOME: home,
		USERPROFILE: home,
		GEMINI_HOME: home,
		AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
		AGY_ACP_FORCE_FILE_STORAGE: "1",
	};
}

function resolveFromHome(value: string, realHome: string): string {
	if (value === "~") return realHome;
	if (value.startsWith("~/") || value.startsWith("~\\")) return path.join(realHome, value.slice(2));
	return path.resolve(value);
}

export function quotaProbeEnv(
	home: string,
	baseEnv: NodeJS.ProcessEnv = process.env,
	options: { preserveGcpAdc?: boolean; platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
	const env = isolatedLoginEnv(home, baseEnv);
	if (!options.preserveGcpAdc) return env;
	const realHome = baseEnv.HOME?.trim() || baseEnv.USERPROFILE?.trim() || os.homedir();
	const platform = options.platform ?? process.platform;
	const explicitAdc = baseEnv.GOOGLE_APPLICATION_CREDENTIALS?.trim();
	if (explicitAdc) {
		env.GOOGLE_APPLICATION_CREDENTIALS = resolveFromHome(explicitAdc, realHome);
		return env;
	}
	if ("GOOGLE_APPLICATION_CREDENTIALS" in env) delete env.GOOGLE_APPLICATION_CREDENTIALS;
	const explicitGcloud = baseEnv.CLOUDSDK_CONFIG?.trim();
	if (explicitGcloud) {
		env.CLOUDSDK_CONFIG = resolveFromHome(explicitGcloud, realHome);
	} else if (platform !== "win32" || !baseEnv.APPDATA?.trim()) {
		env.CLOUDSDK_CONFIG = path.join(realHome, ".config", "gcloud");
	} else if ("CLOUDSDK_CONFIG" in env) {
		delete env.CLOUDSDK_CONFIG;
	}
	return env;
}

export function accountEnvFor(store: AccountStore, accountId: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	return withAccountEnv(baseEnv, store.homeOf(accountId));
}

export function readAccountEmail(geminiHome: string): string | undefined {
	return inspectAccountEmail(geminiHome);
}

export function ensureAccountHome(store: AccountStore, accountId: string): string {
	const home = store.homeOf(accountId);
	fs.mkdirSync(path.join(home, "antigravity-acp"), { recursive: true, mode: 0o700 });
	return home;
}

export function inspectStoreAccount(store: AccountStore, accountId: string) {
	const record: AccountRecord | undefined = store.get(accountId);
	const email = record?.label ?? readAccountEmail(store.homeOf(accountId));
	const health = inspectAntigravityAuth(path.join(store.homeOf(accountId), "antigravity-acp"), accountEnvFor(store, accountId));
	return { record, email, health };
}
