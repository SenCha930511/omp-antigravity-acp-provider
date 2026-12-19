import type { HistoryMatch } from "./history-boundary.ts";
import type { PrefixMismatchReason } from "./pruned-history.ts";
import type { ShadowRebuildReason } from "./runtime.ts";

const MAIN_REASONS = {
  "compaction-invalidated": true,
  "needs-reconstruction": true,
  "cwd-changed": true,
  "model-changed": true,
  "instructions-changed": true,
  "assistant-mismatch": true,
  "assistant-missing": true,
  "mode-changed": true,
  "tools-incompatible": true,
  "history-shortened": true,
  "prefix-mismatch": true,
};

export type MainRebuildReason = keyof typeof MAIN_REASONS;

export const FORK_FALLBACK_REASONS = {
  "unsupported": true,
  "no-checkpoint": true,
  "had-output": true,
  "compaction-pending": true,
  "open-delivery": true,
  "policy-incompatible": true,
  "suffix-mismatch": true,
  "assistant-mismatch": true,
  "prefix-mismatch": true,
  "mode-failed": true,
  "rpc-failed": true,
} as const;

export type ForkFallbackReason = keyof typeof FORK_FALLBACK_REASONS;

export const COLD_START_REASONS = {
  "no-saved-session": true,
  "in-flight-checkpoint": true,
  "checkpoint-version-mismatch": true,
  "cwd-changed": true,
  "restore-failed": true,
} as const;

export type ColdStartReason = keyof typeof COLD_START_REASONS;

export interface RecoveryObservation {
  readonly route: "continue" | "resume" | "fork" | "cold";
  readonly matchedBy?: HistoryMatch["matchedBy"];
  readonly replayedMessages: number;
  readonly historySeedSteps: number;
  readonly fallback?: ForkFallbackReason | ColdStartReason | "ambiguous-history" | "anchor-rejected" | "directory-conflict";
}

// Observations describe the selected route, not the RPC attempts made to reach it.
export function projectRecoveryObservation(value: RecoveryObservation): RecoveryObservation | undefined {
  const { route, replayedMessages, historySeedSteps, matchedBy, fallback } = value;
  if ((route !== "continue" && route !== "resume" && route !== "fork" && route !== "cold") ||
      !Number.isSafeInteger(replayedMessages) || replayedMessages < 0 ||
      !Number.isSafeInteger(historySeedSteps) || historySeedSteps < 0) return;
  const validMatch = matchedBy === "exact" || matchedBy === "system-delta" || matchedBy === "rewrite";
  const validFallback = typeof fallback === "string" && (
    Object.hasOwn(FORK_FALLBACK_REASONS, fallback) || Object.hasOwn(COLD_START_REASONS, fallback) ||
    fallback === "ambiguous-history" || fallback === "anchor-rejected" || fallback === "directory-conflict"
  );
  return {
    route, replayedMessages, historySeedSteps,
    ...(validMatch && { matchedBy }),
    ...(validFallback && { fallback }),
  };
}

export interface ColdRebuildAttribution {
  readonly reason: MainRebuildReason | ColdStartReason;
  readonly forkFallback?: ForkFallbackReason;
}

export interface RebuildMismatchSummary {
  readonly index: number;
  readonly expectedRole: string | undefined;
  readonly actualRole: string | undefined;
  readonly toolName?: string;
  readonly hasPrunedAt: boolean;
  readonly reason: PrefixMismatchReason;
}

export interface RebuildDiagnosticEvent {
  readonly routeKind: "main" | "shadow";
  readonly reason: MainRebuildReason | ShadowRebuildReason;
  /** Committed or pending history for main; absorbed history for shadow. */
  readonly previousCount: number;
  /** Incoming history for main; incoming main history length for shadow. */
  readonly incomingCount: number;
  /** Whether the main binding was restored from disk. */
  readonly restored?: boolean;
  /** Whether a main prefix mismatch could be checked against an in-memory checkpoint. */
  readonly checkpointAvailable?: boolean;
  /** Only present for a located mismatch in the main prefix. */
  readonly firstMismatch?: RebuildMismatchSummary;
  readonly forkFallback?: ForkFallbackReason;
}

const SHADOW_REASONS = {
  cancelled: true,
  failed: true,
  rewind: true,
  "model-or-mode-change": true,
  instructions: true,
} satisfies Record<ShadowRebuildReason, true>;

const MISMATCH_REASONS = {
  "length-mismatch": true,
  exotic: true,
  "digest-mismatch": true,
  "tool-identity-mismatch": true,
  "missing-pruned-at": true,
} satisfies Record<PrefixMismatchReason, true>;

function projectRole(role: unknown): string | undefined {
  return role === "user" || role === "assistant" || role === "system" || role === "developer" || role === "toolResult"
    ? role : undefined;
}

function projectMismatch(mismatch: RebuildMismatchSummary | undefined): RebuildMismatchSummary | undefined {
  if (!mismatch) return;
  const { index, expectedRole, actualRole, hasPrunedAt, reason } = mismatch;
  if (!Number.isSafeInteger(index) || index < 0 || typeof hasPrunedAt !== "boolean" ||
      typeof reason !== "string" || !Object.hasOwn(MISMATCH_REASONS, reason)) return;
  const toolName = Object.hasOwn(mismatch, "toolName") ? mismatch.toolName : undefined;
  return {
    index,
    expectedRole: projectRole(expectedRole),
    actualRole: projectRole(actualRole),
    hasPrunedAt,
    reason,
    ...(typeof toolName === "string" && toolName.length > 0 && { toolName: toolName.slice(0, 128) }),
  };
}

export function projectForkFallbackReason(reason: unknown): ForkFallbackReason | undefined {
  if (typeof reason === "string" && Object.hasOwn(FORK_FALLBACK_REASONS, reason)) return reason as ForkFallbackReason;
}

export function projectColdRebuildReason(reason: unknown): ColdRebuildAttribution["reason"] | undefined {
  if (typeof reason === "string" &&
      (Object.hasOwn(MAIN_REASONS, reason) || Object.hasOwn(COLD_START_REASONS, reason))) {
    return reason as ColdRebuildAttribution["reason"];
  }
}

// Keep trace and in-memory diagnostics on the same content-free allowlist.
export function projectRebuildDiagnosticEvent(event: RebuildDiagnosticEvent): RebuildDiagnosticEvent | undefined {
  const { routeKind, reason, previousCount, incomingCount } = event;
  if ((routeKind !== "main" && routeKind !== "shadow") || typeof reason !== "string" ||
      !Object.hasOwn(routeKind === "main" ? MAIN_REASONS : SHADOW_REASONS, reason) ||
      !Number.isSafeInteger(previousCount) || previousCount < 0 ||
      !Number.isSafeInteger(incomingCount) || incomingCount < 0) return;

  const { restored, checkpointAvailable } = event;
  const prefixMismatch = routeKind === "main" && reason === "prefix-mismatch";
  const firstMismatch = prefixMismatch ? projectMismatch(event.firstMismatch) : undefined;
  const forkFallback = routeKind === "main" ? projectForkFallbackReason(event.forkFallback) : undefined;
  return {
    routeKind,
    reason,
    previousCount,
    incomingCount,
    ...(routeKind === "main" && typeof restored === "boolean" && { restored }),
    ...(prefixMismatch && typeof checkpointAvailable === "boolean" && { checkpointAvailable }),
    ...(firstMismatch && { firstMismatch }),
    ...(forkFallback && { forkFallback }),
  };
}
