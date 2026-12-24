// OMP CredentialSource adapter: lends Antigravity's local logins to the host's
// account selector without exposing token material. Each lent credential is a
// marker that names the account; the adapter owns the real OAuth files.
import type { OAuthCredentials } from "@earendil-works/pi-ai";
import type { AccountStore } from "./account-store.ts";
import { inspectAccountEmail } from "./runtime/acp/antigravity.ts";
import { accountAuthMarker } from "./runtime/constants.ts";

// A finite Date-safe epoch (9999-12-31T23:59:59Z). The adapter refreshes the
// real tokens itself, so a lent login never needs OMP to refresh it.
const FAR_FUTURE_EXPIRES_MS = 253_402_300_799_000;
const POLL_MS = 60_000;

export type LentOAuthCredential = Omit<OAuthCredentials, "refresh">;

export interface SourcedCredential {
  key: string;
  credential: LentOAuthCredential;
}

export interface AccountCredentialSource {
  list(signal?: AbortSignal): Promise<SourcedCredential[]>;
  fetch(key: string, signal?: AbortSignal): Promise<LentOAuthCredential | null>;
  pollMs: number;
}

function isLendable(status: string): boolean {
  return status === "oauth-refreshable" || status === "gcp-adc";
}

function credentialFor(accountId: string, email: string | undefined): LentOAuthCredential {
  return {
    access: accountAuthMarker(accountId),
    expires: FAR_FUTURE_EXPIRES_MS,
    accountId,
    ...(email ? { email } : {}),
  };
}

export function createAccountCredentialSource(store: AccountStore): AccountCredentialSource {
  function primaryEntry(): SourcedCredential | undefined {
    if (!isLendable(store.primaryHealth().status)) return undefined;
    const email = inspectAccountEmail(store.primaryProfileHome());
    return { key: "primary", credential: credentialFor("primary", email) };
  }

  function accountEntry(accountId: string): SourcedCredential | undefined {
    if (!store.get(accountId) || !isLendable(store.healthOf(accountId).status)) return undefined;
    const email = store.emailOf(accountId);
    return { key: accountId, credential: credentialFor(accountId, email) };
  }

  return {
    pollMs: POLL_MS,
    async list(_signal?: AbortSignal): Promise<SourcedCredential[]> {
      const entries: SourcedCredential[] = [];
      const primary = primaryEntry();
      if (primary) entries.push(primary);
      for (const account of store.list()) {
        if (!isLendable(store.healthOf(account.id).status)) continue;
        const email = account.label ?? inspectAccountEmail(store.homeOf(account.id));
        entries.push({ key: account.id, credential: credentialFor(account.id, email) });
      }
      return entries;
    },
    async fetch(key: string, _signal?: AbortSignal): Promise<LentOAuthCredential | null> {
      if (key === "primary") return primaryEntry()?.credential ?? null;
      return accountEntry(key)?.credential ?? null;
    },
  };
}
