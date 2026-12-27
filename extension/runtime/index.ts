// Public runtime surface of the OMP adapter. The build bundles this module into
// extension/runtime.mjs, which is the only runtime import the OMP-facing
// extension may reach at load time (OMP's marketplace launcher cannot resolve
// bare package specifiers inside that dynamic-import subgraph).
export { createAntigravityProvider } from "./provider.ts";
export { AntigravityRuntime, PERMISSION_TOOL_NAME, PERMISSION_RESULT_KIND, authenticateForCredential, syncAntigravityAccountCliToken } from "./runtime.ts";
export type { OmpSessionContinuity, OmpStreamOptions } from "./runtime.ts";
export { MANAGED_AUTH_MARKER, accountAuthMarker, isInvalidAccountAuthMarker, isManagedAuthMarker, parseAccountAuthMarker, sharedDaemonCredentialFingerprint, usableApiKey } from "./constants.ts";
export { loadConfig, migrateLegacyConfig, savePermissionMode } from "./config.ts";
export {
  inspectAntigravityAuth,
  inspectAntigravityCliQuotaAuth,
  hasAntigravityAuth,
  clearAntigravityCredentials,
  clearAntigravityAccountCredentials,
  clearAntigravityLegacyGlobalCredentials,
  clearAntigravityLogoutMarker,
  gcloudConfigDir,
  isAntigravityLoggedOut,
  resolveAntigravityAcpDirectory,
  resolveAntigravityAccountAcpDirectory,
  resolveAntigravityAccountCliTokenPath,
  resolveAntigravityAccountCliTokenSource,
  resolveAntigravityCliTokenPath,
  resolveAntigravityCliTokenSource,
  type AntigravityCliQuotaAuth,
} from "./acp/antigravity.ts";
export { sessionModes } from "./acp/session-state.ts";
export { createQuotaWorkingDirectory } from "./acp/quota.ts";
export { describeCredentialStorage } from "./acp/credential-storage.ts";
export { FALLBACK_MODELS, projectModels } from "./models.ts";
export { AcpSessionStore, registerSessionStoreMutationObserver, SESSION_STORE_TTL_MS } from "../session-store.ts";
export {
  checkAntigravityAcpUpdate,
  ensureAntigravityAcpReady,
  ensureManagedRuntime,
  inspectRuntimeSetup,
  prepareManagedRuntime,
  updateAntigravityAcpRuntime,
  type RuntimeSetupChannel,
  type RuntimeSetupStatus,
  type RuntimeUpdateStatus,
} from "./managed.ts";
export {
  checkManagedAgyCliUpdate,
  ensureManagedAgyCli,
  inspectManagedAgyCli,
  managedAgyCliPlatformKey,
  managedAgyCliRoot,
  resolveManagedAgyCli,
  resolveVerifiedManagedAgyCli,
  updateManagedAgyCli,
  verifyManagedAgyCli,
  verifyManagedAgyCliSync,
  type ManagedAgyCliInstallRecord,
  type ManagedAgyCliUpdateStatus,
  type ResolvedManagedAgyCli,
} from "./agy-cli.ts";
export { planToolProjection, PiMcpBridge } from "./tools/bridge.ts";
export { PiEventWriter } from "./stream/pi-events.ts";
export { usageFromPrompt } from "../usage.ts";
export { TierConnection } from "../tier-connection.ts";
export { SessionCleanup } from "../session-cleanup.ts";
export { inspectSharedDaemons, stopSharedDaemons, type SharedDaemonClientOptions } from "./acp/shared-daemon-client.ts";
export type { SharedDaemonStatus } from "./acp/shared-daemon-protocol.ts";
export type { AntigravityTransport } from "./process.ts";
export { Type } from "typebox";
// Adapter config edits need the same cross-process lock the bundled stores
// use, and a bare package import cannot be resolved from the load-time graph.
export { lock as lockFile } from "proper-lockfile";
