import { createHash } from "node:crypto";
import packageJson from "../../package.json" with { type: "json" };

export const PACKAGE_VERSION = packageJson.version;
export const ANTIGRAVITY_ACP_VERSION = "1.1.1";
export const ACP_SDK_VERSION = "1.8.0";
export const ACP_PROTOCOL_VERSION = 1;
export const MANAGED_AUTH_MARKER = "pi-antigravity-acp:managed-by-antigravity";
const ACCOUNT_AUTH_MARKER_PREFIX = "pi-antigravity-acp:account:";
const MAX_ACCOUNT_ID_LENGTH = 64;

function isMarkerAccountId(accountId: string): boolean {
  if (accountId === "primary") return true;
  return accountId.length > 0 && accountId.length <= MAX_ACCOUNT_ID_LENGTH && /^[A-Za-z0-9_-]+$/.test(accountId);
}

// Account markers let OMP's credential pool name the Antigravity login a
// request selected. Like the generic managed marker they are placeholders, not
// secrets; the adapter owns the real OAuth files for each account.
export function accountAuthMarker(accountId: string): string {
  if (!isMarkerAccountId(accountId)) throw new Error(`Invalid account id: ${accountId}`);
  return `${ACCOUNT_AUTH_MARKER_PREFIX}${accountId}`;
}

export function parseAccountAuthMarker(apiKey: string | undefined): string | undefined {
  const trimmed = apiKey?.trim();
  if (!trimmed?.startsWith(ACCOUNT_AUTH_MARKER_PREFIX)) return undefined;
  const accountId = trimmed.slice(ACCOUNT_AUTH_MARKER_PREFIX.length);
  return isMarkerAccountId(accountId) ? accountId : undefined;
}

/** True when the value claims to be an account marker but carries an invalid id.
 * Callers must reject this instead of treating it like the generic marker. */
export function isInvalidAccountAuthMarker(apiKey: string | undefined): boolean {
  const trimmed = apiKey?.trim();
  return Boolean(trimmed?.startsWith(ACCOUNT_AUTH_MARKER_PREFIX)) && parseAccountAuthMarker(trimmed) === undefined;
}

// Managed markers (the generic fallback and every account marker) are
// OMP-local placeholders that keep the provider visible after logout; they are
// not secrets and must never authorize a request by themselves.
export function isManagedAuthMarker(apiKey: string | undefined): boolean {
  const trimmed = apiKey?.trim();
  if (!trimmed) return false;
  return trimmed === MANAGED_AUTH_MARKER || trimmed.startsWith(ACCOUNT_AUTH_MARKER_PREFIX);
}

// A real request credential is a non-empty trimmed value that is not a
// managed placeholder.
export function usableApiKey(apiKey: string | undefined): string | undefined {
  const trimmed = apiKey?.trim();
  return trimmed && !isManagedAuthMarker(trimmed) ? trimmed : undefined;
}
// Shared daemons must never mix request credentials: a daemon keyed for one
// API key (or the managed local login) never accepts another. The secret is
// hashed, never stored; account markers stay distinct per account.
export function sharedDaemonCredentialFingerprint(apiKey: string | undefined): string {
  const accountId = parseAccountAuthMarker(apiKey);
  if (accountId) return `account:${accountId}`;
  const key = usableApiKey(apiKey);
  return key ? `key:${createHash("sha256").update(key).digest("hex")}` : "managed";
}
export const PERMISSION_TOOL_NAME = "antigravity_acp_permission";
export const PERMISSION_RESULT_KIND = "pi-antigravity-acp-permission-v1";
export const BRIDGED_TOOL_RESULT_KIND = "pi-antigravity-acp-tool-v1";
