import fs from "node:fs";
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

/** Environment for top-level agy CLI commands that address an isolated profile
 * (`agy login` and the `/usage` quota probe): the CLI resolves its token from
 * HOME and its app-data tree from GEMINI_HOME, so an isolated profile pins both
 * plus the file-only stores. Health and inference keep the real HOME so GCP ADC
 * still resolves the user's gcloud config. */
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
