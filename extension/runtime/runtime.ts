import { AcpFailure, acpFailureHint, classifyAcpFailure, type AcpFailureContext } from "../acp-errors.ts";
import { isFixedTerminalNotice } from "../agent-notices.ts";
import { ToolRelay, resolveRelayConfig, relayControlTool, projectedMcpName, TOOL_RELAY_CONTROL_NAME } from "./tools/relay.ts";
import { RelayDelivery, hasUndeliveredRelay, relayNoticeCallId, type DeliveryBatch, type DeliveryDecision, type DeliveryEntry } from "./tools/delivery.ts";
import { claimContinuation } from "../continuation-claim.ts";
import { drainCancelledTurn, isSteerAbort, steerMode } from "../turn-cancellation.ts";
import { createHistoryFingerprintMemo, createStructuredFingerprintMemo } from "./binding.ts";
import { captureImageHistoryCheckpoint, matchesImageHistoryCheckpoint, type ImageHistoryCheckpoint } from "./image-history.ts";
import {
	capturePrunedHistoryCheckpoint,
	isHistorySystemMessage,
	isPrunedToolResultMatch,
	matchPrunedHistoryCheckpoint,
	type PrefixMismatchInfo,
	type PrunedHistoryCheckpoint,
} from "./pruned-history.ts";
import {
	projectRebuildDiagnosticEvent, type MainRebuildReason, type RebuildDiagnosticEvent,
	type ColdStartReason, type ColdRebuildAttribution, type ForkFallbackReason,
} from "./rebuild-diagnostic.ts";
export type { MainRebuildReason, RebuildDiagnosticEvent, RebuildMismatchSummary } from "./rebuild-diagnostic.ts";
import { HistorySeedError, HistorySeedGuard, resolveSeedTimeouts, type HistorySeedFailureCode, type HistorySeedRouteKind, type HistorySeedTimeouts } from "./history-seed.ts";
import {
	cleanOmpSystemInstructions,
	ompToolGuidance,
	supportsReplaceableSystemPrompt,
	isCanonicalForkMessageId,
	supportsTargetedSessionFork,
	type NativeToolMode,
	type SessionRoutingKind,
} from "../tool-routing.ts";
import { cloakText, turnsAway } from "../prompt-cloak.ts";
import type {
	ContentBlock,
	InitializeResponse,
	McpServer,
	PromptCapabilities,
	PromptResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import {
	collapseSystemMessages,
	getCurrentSystemPrompt,
	getCurrentTools,
	normalizeContext,
	type Context,
	type SimpleStreamOptions,
	type ThinkingLevel,
	type ToolResultMessage,
	type TextContent,
	type ToolCall,
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	clearAntigravityCredentials,
	inspectAntigravityAuth,
	type AntigravityAuthHealth,
} from "./acp/antigravity.ts";
import { AcpForkSetupError, AntigravityAcpConnection, type AntigravityConnectionOptions } from "./acp/connection.ts";
import { abortError, AntigravityAcpError, errorMessage } from "./acp/errors.ts";
import { contextOverflow, parseUsageQuota, quotaExhaustion, type AntigravityQuotaSnapshot } from "../usage-accounting.ts";
import { AcpSessionStore, type SavedForkEvidence, type SavedSessionRecord } from "../session-store.ts";
import type { OmpProviderSessionState, ServerManagedSessionMark } from "../omp-session-lifecycle.ts";
import { sessionModels, sessionModes, type AcpModelInfo, type AcpNewSessionResponse, type SessionState } from "./acp/session-state.ts";
import {
	MANAGED_AUTH_MARKER,
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
	sharedDaemonCredentialFingerprint,
	usableApiKey,
} from "./constants.ts";
export { MANAGED_AUTH_MARKER, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME, usableApiKey } from "./constants.ts";
import { mapSessionUpdate } from "./acp/events.ts";
import { ensureAntigravityAcpReady } from "./managed.ts";
import { HeadlessOAuthRelay, shouldUseHeadlessOAuth } from "./acp/headless-oauth.ts";
import {
	PiMcpBridge,
	piToolFingerprint,
	planProjectedToolNames,
	planToolProjection,
	type ToolOmission,
	type PiToolInvocation,
} from "./tools/bridge.ts";
import type { PermissionMode } from "./config.ts";
import { type AntigravityModel, resolveAcpModelId } from "./models.ts";
import {
	buildPromptParts,
	currentSystemInstructions, estimateContextTokens, stableSystemInstructions,
	type PromptParts, type TransferBlock,
} from "./prompt.ts";
import { isJsonObject } from "./stream/json.ts";
import { isCompactionSummaryRoutingId, resolveSessionRoute, type SessionRoute } from "./routing.ts";
import { PiEventWriter } from "./stream/pi-events.ts";
import { usageFromPrompt, type PromptUsageResult } from "../usage.ts";
import { RuntimeMetrics } from "./status.ts";

const QUOTA_WORKDIR = join(tmpdir(), "omp-antigravity-acp-quota");

function quotaWorkingDirectory(): string {
	try { mkdirSync(QUOTA_WORKDIR, { recursive: true, mode: 0o700 }); } catch { /* The ACP server reports an unusable cwd. */ }
	return QUOTA_WORKDIR;
}

const ompMessageFingerprintMemo = createHistoryFingerprintMemo();

interface OmpQuotaRequest {
	epoch: number;
	owner: string;
	controller: AbortController;
	subscribers: number;
	snapshot: Promise<AntigravityQuotaSnapshot>;
}

const PERMISSION_TIMEOUT_MS = 120_000;
const TOOL_BATCH_MS = 100;

// OMP's per-provider image budget floor (session/provider-image-budget.ts).
// This adapter's provider name is not in the table, so it gets the floor.
const OMP_PROVIDER_IMAGE_BUDGET = 5;

// OMP passes its routing identity beside the Pi stream options. The complete Pi
// option object stays intact; only these adapter-only fields are read here.
export interface OmpStreamOptions extends Omit<SimpleStreamOptions, "reasoning"> {
	reasoning?: ThinkingLevel | string;
	/** Owning main routing id for an OMP side (`/btw`) request. */
	parentSessionId?: string;
	/** OMP prompt cache key; carried through unchanged. */
	promptCacheKey?: string;
	/** Lifecycle operations for this request's owning provider state. */
	ompSessionContinuity?: OmpSessionContinuity;
}

interface PendingPermission {
	id: string;
	request: RequestPermissionRequest;
	resolve: (response: RequestPermissionResponse) => void;
	timer: ReturnType<typeof setTimeout>;
}

interface PendingPiTool {
	invocation: PiToolInvocation;
	/** Resolve the MCP request and release its bounded work-watchdog hold. */
	resolve: (result: CallToolResult) => void;
}

// A main binding checkpoints OMP transcript history in the session store. A
// shadow binding checkpoints only what its own ACP session absorbed: it never
// reads or writes the main checkpoint, the store, or the OMP source mapping.
export type ShadowRebuildReason = "cancelled" | "failed" | "rewind" | "model-or-mode-change" | "instructions";

export type ShadowCheckpoint =
	| {
		kind: "clean";
		/** Normalized fingerprints of every side-context message at dispatch. */
		fingerprints: readonly string[];
		/** Leading main-history messages; the trailing ephemeral scaffold is excluded. */
		absorbed: number;
		mainCheckpoint?: PrunedHistoryCheckpoint;
		modelId: string;
		mode: PermissionMode;
		instructions: string;
	}
	| { kind: "uncertain"; reason: ShadowRebuildReason };

export interface OmpModelPromptEvidence {
	messageId: string | undefined;
	continuedPhysicalPrompt: boolean;
	anchorInvalidated: boolean;
	sawMutedOrHiddenActivity: boolean;
}

type CancelledBase = Extract<SavedForkEvidence, { kind: "cancelled-base" }>;
type ForkRebase = Pick<CommittedBaselineView, "ompPrunedCheckpoint" | "ompImageCheckpoint">;
interface PendingForkTurn extends OmpModelPromptEvidence {
	base?: CancelledBase;
	rebase?: ForkRebase;
	cancellationUnsafe: boolean;
	explicitAbort: boolean;
}

type ActiveMainTurnOutcome =
	| { kind: "handled" }
	| { kind: "queue"; invalidatedReason?: MainRebuildReason; invalidatedForkFallback?: ForkFallbackReason };

interface ForkBaseProof {
	readonly evidence: CancelledBase;
	readonly prefix: Context["messages"];
	readonly prefixFingerprint: string;
	readonly conversationFingerprint: string;
	readonly matchKind: "exact" | "system-delta" | "rebase";
	readonly includeSystemPrompt: boolean;
	readonly unseenStart: number;
}

type ForkFallback = { kind: "fallback"; reason: ForkFallbackReason; firstMismatch?: PrefixMismatchInfo };
type MainForkDecision = { kind: "not-applicable" } | ForkFallback | { kind: "eligible"; proof: ForkBaseProof };
type MainForkOutcome = { kind: "adopted"; unseenStart: number } | ForkFallback;
type Persistence = { persisted: boolean; retained: boolean };

interface Binding {
 ompFallbackContextTokens?: number; ompInFlight: boolean; ompInvalidated: boolean; ompCompactionInvalidated?: boolean; ompSeeding?: boolean; ompSeedGuard?: HistorySeedGuard; ompImageCheckpoint?: ImageHistoryCheckpoint; ompDropPromise?: Promise<void>; ompExpectedAssistantHasOutput: boolean; ompExpectedAssistantNormalized?: string; ompUnabsorbedToolBoundary?: boolean; ompUnabsorbedToolBoundaryFingerprint?: string; ompUnabsorbedToolBoundaryNormalized?: string; ompConversationFingerprint?: string; ompReleaseLease?: (wait?: boolean) => Promise<void>; pendingConversationFingerprint?: string; relay: ToolRelay; delivery: RelayDelivery; relayBridge?: PiMcpBridge; relayFingerprint: string;
	ompPendingImageCheckpoint?: ImageHistoryCheckpoint;
	ompPrunedCheckpoint?: PrunedHistoryCheckpoint;
	ompPendingPrunedCheckpoint?: PrunedHistoryCheckpoint;
	ompTerminalStopReason?: PromptResponse["stopReason"];
	boundaryUsageRev: number;
	lastToolBoundaryUsageSource: "server" | "none";
	lastCommittedContextTokensSource?: PromptUsageResult["contextTokensSource"];
	ompCatalogModelId?: string;
	serverManagedObserver?: OmpSessionContinuity;
	ompCancelledCheckpoint?: boolean;
	ompCancelledHadOutput?: boolean;
	ompForkEvidence?: SavedForkEvidence;
	ompForkBaseRebase?: ForkRebase;
	ompForkUnconfirmed?: true;
	ompPendingForkTurn?: PendingForkTurn;
	ompForkInvalidation?: Promise<boolean>;
	ompSavingForkEvidence?: boolean;
	ompForkPreparing?: boolean;
	ompCompactedCandidates?: Set<string>;
	key: string;
	route: SessionRoute;
	/** Present only for a shadow binding. */
	shadow?: ShadowCheckpoint;
	cwd: string;
	connection: AntigravityAcpConnection;
	initialize: InitializeResponse;
	session: AcpNewSessionResponse;
	mode: PermissionMode;
	instructionsFingerprint: string | undefined;
	ompReplaceableSystemPrompt: boolean;
	ompHotReplacingInstructions: boolean;
	ompRestoredInstructionDelta: boolean;
	ompCompactionCompletedRev: number;
	ompCompactionAppliedRev: number;
	ompToolsRefreshPending: boolean;
	/** Owner of main-turn cleanup, including a checkpoint write before the prompt is active. */
	ompAdmissionCompletion?: Promise<void>;
	mcpServers: readonly McpServer[];
	needsReconstruction: boolean;
	modelId: string;
	/** Model that established the committed boundary, independent of the current ACP selection. */
	ompCompletedModelId?: string;
	messageCount: number;
	historyFingerprint: string;
	expectedAssistantFingerprint: string | undefined;
	pendingContextCount: number;
	pendingContextFingerprint: string;
	writer: PiEventWriter | undefined;
	permission: PendingPermission | undefined;
	pendingTools: Map<string, PendingPiTool>;
	toolBatchTimer: ReturnType<typeof setTimeout> | undefined;
	bridge: PiMcpBridge | undefined;
	toolFingerprint: string;
	omittedTools: ToolOmission[];
	turnCompletion: Promise<void> | undefined;
	abortRequested: boolean;
	piSessionId: string | undefined;
	restored: boolean;
}

interface CommittedBaselineView {
	readonly ompCompletedModelId?: string;
	readonly messageCount: number;
	readonly historyFingerprint: string;
	readonly ompConversationFingerprint?: string;
	readonly instructionsFingerprint: string | undefined;
	readonly expectedAssistantFingerprint: string | undefined;
	readonly ompCancelledCheckpoint?: boolean;
	readonly ompPrunedCheckpoint?: PrunedHistoryCheckpoint;
	readonly ompImageCheckpoint?: ImageHistoryCheckpoint;
	readonly needsReconstruction: boolean;
	readonly ompInvalidated: boolean;
}

interface CompletedTurnAdmission extends CommittedBaselineView {
	readonly acpSessionId: string;
	readonly ompCheckpointVersion: 1 | 2;
	readonly ompCompletedModelId: string;
	readonly expectedAssistantFingerprint: string;
	readonly ompCancelledCheckpoint: false;
	readonly needsReconstruction: false;
	readonly ompInvalidated: false;
}

interface HistoryRebaseMatch {
	readonly matched: boolean;
	readonly firstMismatch?: PrefixMismatchInfo;
}

interface PrefixRebaseEvaluation {
	readonly prefix: Context["messages"];
	readonly prefixFingerprint: string;
	readonly systemDeltaAccepted: boolean;
	readonly rebase: HistoryRebaseMatch;
}

const NO_HISTORY_REBASE: HistoryRebaseMatch = { matched: false };

type HotReplaceOutcome =
	| { status: "replaced"; session: AcpNewSessionResponse; rebased: boolean }
	| { status: "skipped"; reason: MainRebuildReason; firstMismatch?: PrefixMismatchInfo }
	| { status: "mode-failed" }
	| { status: "failed" };

function checkpointVersion(binding: Binding): 1 | 2 {
	return binding.ompReplaceableSystemPrompt ? 2 : 1;
}

function isConnectionUsable(connection: AntigravityAcpConnection): boolean {
	return connection.process.alive && !connection.closing;
}

// TierConnection computes routing metadata for the owned connection's session
// methods. The owned base connection forwards it through standard ACP requests.
export interface OmpRoutedConnection {
	forkSession?: AntigravityAcpConnection["forkSession"];
	closeSupersededSession?: AntigravityAcpConnection["closeSupersededSession"];
	protectSupersededSharedSession?: (sessionId: string) => Promise<void>;
	releaseSupersededSharedLease?: (sessionId: string) => Promise<void>;
	hasCleanupRegistry?: () => boolean;
	toolRouting?: { nativeTools: NativeToolMode; channel: "pending" | "system-append" | "legacy-prompt" };
	setOmpSystemInstructions?: (text: string) => void;
	setOmpDeferSystemPromptToResume?: (defer: boolean) => void;
	setOmpSessionKind?: (kind: SessionRoutingKind) => void;
	setOmpProjectedToolNames?: (names: readonly string[]) => void;
	setOmpContextWindow?: (sessionId: string, contextWindow: number) => void;
	getContextUsageRevision?: (sessionId: string) => number;
	getFreshContextTokens?: (sessionId: string, sinceRev: number) => number | undefined;
	promptWithMinUsageRev?: (
		request: Parameters<AntigravityAcpConnection["prompt"]>[0],
		signal: AbortSignal | undefined,
		minUsageRev: () => number,
		evidence?: OmpModelPromptEvidence,
	) => Promise<PromptResponse>;
}

export interface OmpSessionContinuity {
	readonly scope: OmpProviderSessionState;
	setServerManagedMark(sessionId: string, mark: ServerManagedSessionMark): void;
	clearServerManagedMark(sessionId: string): void;
}

interface BindingInstructions {
	readonly text: string;
	readonly fingerprint: string;
}

type SeedUsage = PromptUsageResult | undefined;

interface SeedStepMeta {
	readonly routeKind: HistorySeedRouteKind;
	readonly stepIndex: number;
	readonly stepCount: number;
	readonly stepBytes: number;
}

function seedStepBytes(step: readonly ContentBlock[]): number {
	let bytes = 0;
	for (const block of step) {
		if (block.type === "text") bytes += Buffer.byteLength(block.text, "utf8");
		else if (block.type === "resource" && "text" in block.resource && typeof block.resource.text === "string") {
			bytes += Buffer.byteLength(block.resource.text, "utf8");
		}
	}
	return bytes;
}

function contextControlMembership(names: readonly string[]): string {
	return ["context_notes", "new_context"].filter(name => names.includes(name)).join(",");
}

function normalizeBoundaryContentBlock(block: unknown): Array<TextContent | ToolCall> {
	if (typeof block !== "object" || block === null) return [];
	const type = Reflect.get(block, "type");
	if (type === "text") {
		const text = Reflect.get(block, "text");
		return typeof text === "string" && text.length > 0 ? [{ type: "text", text }] : [];
	}
	if (type === "toolCall") {
		const id = Reflect.get(block, "id"), name = Reflect.get(block, "name"), args = Reflect.get(block, "arguments");
		if (typeof id !== "string" || typeof name !== "string" || !isJsonObject(args)) return [];
		return [{ type: "toolCall", id, name, arguments: args }];
	}
	return [];
}

function ompRoutingChannel(connection: AntigravityAcpConnection): OmpRoutedConnection["toolRouting"] {
	return (connection as AntigravityAcpConnection & OmpRoutedConnection).toolRouting;
}

// The failure classifier only calls a 429 a prompt rejection when the session
// itself carried a phrase agy refuses. The append channel sends cleaned text
// and disabled mode cloaks the known phrases away, so the hint must describe
// what the session received, not the raw OMP instructions.
function promptFingerprinted(routing: OmpRoutedConnection["toolRouting"], instructions: string): boolean {
	if (routing?.channel !== "system-append") return turnsAway(instructions);
	const cleaned = cleanOmpSystemInstructions(instructions);
	return turnsAway(routing.nativeTools === "disabled" ? cloakText(cleaned).text : cleaned);
}

export interface PermissionView {
	id: string;
	title: string;
	options: Array<{ id: string; label: string; kind: string }>;
}

export interface ManualGoogleLoginInteraction {
	showAuthorizationUrl: (url: string, instructions: string) => void;
	promptForCallback: (signal: AbortSignal) => Promise<string>;
}

export interface PermissionToolResult {
	kind: typeof PERMISSION_RESULT_KIND;
	requestId: string;
	optionId?: string;
	cancelled: boolean;
}

export interface RuntimeSnapshot {
	bindings: number;
	permissionMode: PermissionMode;
	metrics: ReturnType<RuntimeMetrics["snapshot"]>;
	processes: Array<{
		key: string;
		role: "main" | "shadow";
		shadow?: { kind: ShadowCheckpoint["kind"]; absorbed?: number };
		pid?: number;
		generation: number;
		sessionId: string;
		modelId: string;
		confirmedPermissionMode: PermissionMode;
		omittedTools: ToolOmission[];
		alive: boolean;
		waitingForPermission: boolean;
		waitingForTools: number;
		agentVersion: string | undefined;
		mcpHttp: boolean;
		restored: boolean;
		ignoredStdoutNoiseLines: number;
		stderrTail?: string;
	}>;
}

export type AntigravityConnectionFactory = (options: AntigravityConnectionOptions) => AntigravityAcpConnection;

function defaultQuotaRefreshDelay(signal: AbortSignal, delayMs: number): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	let timer: ReturnType<typeof setTimeout>;
	const onAbort = () => {
		clearTimeout(timer);
		signal.removeEventListener("abort", onAbort);
		reject(abortError());
	};
	timer = setTimeout(() => {
		signal.removeEventListener("abort", onAbort);
		resolve();
	}, delayMs);
	signal.addEventListener("abort", onAbort, { once: true });
	if (signal.aborted) onAbort();
	return promise.finally(() => {
		signal.removeEventListener("abort", onAbort);
		clearTimeout(timer);
	});
}

export class AntigravityRuntime {
          private readonly ompSystemMemo = createStructuredFingerprintMemo();
          private readonly ompToolsMemo = createStructuredFingerprintMemo();
          private ompMessagesFingerprint(messages: Context["messages"]): string { return messagesFingerprint(messages, this.ompSystemMemo); }
          private ompMessageFingerprint(message: Context["messages"][number]): string { return messageFingerprint(message, this.ompSystemMemo); }
	private ompCaptureHistory(binding: Binding, messages: Context["messages"], active: boolean): void {
		const fingerprint = (message: Context["messages"][number]) => this.ompMessageFingerprint(message);
		const pruned = capturePrunedHistoryCheckpoint(messages, fingerprint);
		const images = captureImageHistoryCheckpoint(messages, fingerprint);
		if (active) {
			binding.ompPendingPrunedCheckpoint = pruned;
			binding.ompPendingImageCheckpoint = images;
		} else {
			binding.ompPrunedCheckpoint = pruned;
			binding.ompImageCheckpoint = images;
		}
	}

	// Prove that the ACP session has already absorbed this prefix without
	// replacing its checkpoints until the caller is admitted.
	private ompMatchRebaseHistory(
		baseline: Binding | CommittedBaselineView,
		context: Context,
		prefix: Context["messages"],
		current: string,
		active: boolean,
		allowInstructionDelta = false,
	): HistoryRebaseMatch {
		const pending = active && "pendingContextCount" in baseline ? baseline : undefined;
		const pruned = pending ? pending.ompPendingPrunedCheckpoint : baseline.ompPrunedCheckpoint;
		const images = pending ? pending.ompPendingImageCheckpoint : baseline.ompImageCheckpoint;
		const count = pending ? pending.pendingContextCount : baseline.messageCount;
		const accepted = pending ? pending.pendingContextFingerprint : baseline.historyFingerprint;
		if ((!pruned?.hasToolResults && !images) || count === 0 || prefix.length !== count ||
			current === accepted || baseline.needsReconstruction || baseline.ompInvalidated ||
			(!allowInstructionDelta && (baseline.instructionsFingerprint === undefined || baseline.instructionsFingerprint !== instructionFingerprint(context)))) {
			return NO_HISTORY_REBASE;
		}
		const fingerprint = (message: Context["messages"][number]) => this.ompMessageFingerprint(message);
		const proof = pruned?.hasToolResults
			? matchPrunedHistoryCheckpoint(pruned, prefix, fingerprint, { allowSystemDelta: true })
			: undefined;
		const imageCount = this.ompContextImageCount(context.messages);
		const imageMatch = proof?.kind !== "matched" && images !== undefined &&
			!(proof?.kind === "mismatch" && proof.firstMismatch.reason === "exotic") &&
			Number.isSafeInteger(imageCount) &&
			matchesImageHistoryCheckpoint(images, prefix, fingerprint, {
				requireMarker: imageCount > OMP_PROVIDER_IMAGE_BUDGET,
				acceptUnchanged: true,
				allowRebased(index, message) {
					const record = pruned?.records[index];
					return record !== undefined && (record.role === "system" && isHistorySystemMessage(message) ||
						isPrunedToolResultMatch(record, message));
				},
			});
		if (proof?.kind === "matched" || imageMatch) return { matched: true };
		return proof?.kind === "mismatch" ? { matched: false, firstMismatch: proof.firstMismatch } : NO_HISTORY_REBASE;
	}

	private ompCommitRebaseHistory(binding: Binding, prefix: Context["messages"], current: string, active: boolean): void {
		const conversation = this.ompMessagesFingerprint(prefix.filter(message => message.role !== "system"));
		if (active) {
			binding.pendingContextFingerprint = current;
			binding.pendingConversationFingerprint = conversation;
		} else {
			binding.historyFingerprint = current;
			binding.ompConversationFingerprint = conversation;
		}
		// A rebase only moves the fingerprints. Keep the image checkpoint on the
		// history the ACP session actually absorbed so an older queued view can
		// still rebase back; the pruned checkpoint follows the accepted prefix.
		const pruned = capturePrunedHistoryCheckpoint(prefix, message => this.ompMessageFingerprint(message));
		if (active) binding.ompPendingPrunedCheckpoint = pruned; else binding.ompPrunedCheckpoint = pruned;
	}

	private ompRebaseHistory(
		binding: Binding, context: Context, prefix: Context["messages"], current: string, active: boolean,
	): PrefixMismatchInfo | undefined {
		const match = this.ompMatchRebaseHistory(binding, context, prefix, current, active);
		if (match.matched) this.ompCommitRebaseHistory(binding, prefix, current, active);
		return match.firstMismatch;
	}

	private ompMatchesSystemDelta(
		context: Context, prefix: Context["messages"], instructions: string | undefined, conversation: string | undefined,
	): boolean {
		return instructions !== undefined && conversation !== undefined && prefix.some(message => message.role === "system") &&
			instructions === instructionFingerprint(context) &&
			this.ompMessagesFingerprint(prefix.filter(message => message.role !== "system")) === conversation;
	}

	private ompEvaluateCommittedPrefix(baseline: CommittedBaselineView, context: Context): PrefixRebaseEvaluation {
		const messages = context.messages;
		const prefix = messages.length <= baseline.messageCount ? messages : messages.slice(0, baseline.messageCount);
		const prefixFingerprint = this.ompMessagesFingerprint(prefix);
		const systemDeltaAccepted = !baseline.needsReconstruction && prefix.length === baseline.messageCount &&
			prefixFingerprint !== baseline.historyFingerprint &&
			this.ompMatchesSystemDelta(context, prefix, baseline.instructionsFingerprint, baseline.ompConversationFingerprint);
		const rebase = systemDeltaAccepted
			? NO_HISTORY_REBASE
			: this.ompMatchRebaseHistory(baseline, context, prefix, prefixFingerprint, false);
		return { prefix, prefixFingerprint, systemDeltaAccepted, rebase };
	}
          // Best-effort count of the images OMP's clamp can see. Any exotic
          // shape reports "over budget" so the caller rebuilds conservatively.
          private ompContextImageCount(messages: Context["messages"]): number {
            try {
              let count = 0;
              for (const message of messages) {
                if (message.role === "assistant" || !Array.isArray(message.content)) continue;
                for (const block of message.content) {
                  if (block !== null && typeof block === "object" && Reflect.get(block, "type") === "image") count++;
                }
              }
              return count;
            } catch {
              return Number.POSITIVE_INFINITY;
            }
          }
          private ompToolsFingerprint(tools: NonNullable<Context["tools"]>): string { return this.ompToolsMemo(tools, () => piToolFingerprint(tools)); }
          private ompRelayConfig() {
            const base = resolveRelayConfig();
            return this.ompRelayThresholdMs === undefined
              ? base
              : { ...base, thresholdMs: this.ompRelayThresholdMs, fingerprint: `${base.fingerprint}:test:${this.ompRelayThresholdMs}` };
          }
          private ompRelayCollision(tools: NonNullable<Context["tools"]>): string | undefined {
            if (!this.ompRelayConfig().enabled) return undefined;
            return tools.find(tool => projectedMcpName(tool.name) === TOOL_RELAY_CONTROL_NAME)?.name;
          }
          private ompTurnTools(route: SessionRoute, tools: Context["tools"]): NonNullable<Context["tools"]> {
            return isCompactionSummaryRoutingId(route.routingId) ? [] : tools ?? [];
          }
          private ompCanSyncTools(binding: Binding, tools: NonNullable<Context["tools"]>): boolean {
            if (binding.relayFingerprint !== this.ompRelayConfig().fingerprint) return false;
            if (binding.initialize.agentCapabilities?.mcpCapabilities?.http === true) {
              // A parked continuation can sync the projection without registering
              // a server. Check the actual descriptor even on a fingerprint hit.
              const registered = binding.bridge !== undefined && binding.mcpServers.some(server => server.name === "pi-bridge");
              if (registered && binding.toolFingerprint === this.ompToolsFingerprint(tools)) return true;
              const next = planProjectedToolNames(tools);
              if (next.length > 0 && !registered) return false;
              return contextControlMembership(binding.bridge?.projectedToolNames ?? []) === contextControlMembership(next);
            }
            return true;
          }
          private ompSyncTools(binding: Binding, tools: NonNullable<Context["tools"]>): void {
            const relayCollision = this.ompRelayCollision(tools);
            if (relayCollision) throw new AntigravityAcpError("invalid_input", "Tool " + relayCollision + " collides with the relay control tool " + TOOL_RELAY_CONTROL_NAME + "; rename it or disable OMP_ACP_TOOL_RELAY_MS");
            const nextFp = this.ompToolsFingerprint(tools);
            if (binding.toolFingerprint === nextFp) return;
            if (binding.bridge) {
              binding.bridge.updateTools(tools);
              binding.omittedTools = [...binding.bridge.omissions];
            } else {
              binding.omittedTools = binding.initialize.agentCapabilities?.mcpCapabilities?.http === true
                ? planToolProjection(tools)
                : tools.filter((tool) => tool.name !== PERMISSION_TOOL_NAME).map((tool) => ({ name: tool.name, reason: "Agent did not advertise MCP over HTTP" }));
            }
            const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
            routed.setOmpProjectedToolNames?.(binding.bridge?.projectedToolNames ?? []);
            binding.toolFingerprint = nextFp;
            binding.relayFingerprint = this.ompRelayConfig().fingerprint;
            // A first-turn tool/permission yield has no committed messages yet.
            if (binding.messageCount > 0 || binding.turnCompletion) binding.ompToolsRefreshPending = true;
          }
          private ompDeliveryDecision(binding: Binding, context: Context, unseenStart: number, prefixVerified = false): DeliveryDecision | undefined {
            if (binding.delivery.open().length === 0) return undefined;
            const absorbed = binding.pendingContextCount;
            const prefixIntact = prefixVerified || (context.messages.length >= absorbed &&
              this.ompMessagesFingerprint(context.messages.slice(0, absorbed)) === binding.pendingContextFingerprint);
            const arriving = new Set<string>();
            let newUserRequest = false;
            // Only results in the outgoing history can replace a relay envelope.
            // The restored connection has no pending turn, but ACP still has the committed prefix.
            for (let i = unseenStart; i < context.messages.length; i++) {
              const message = context.messages[i]!;
              if (message.role === "user") newUserRequest = true;
              if (message.role === "toolResult" && typeof message.toolCallId === "string") arriving.add(message.toolCallId);
            }
            return binding.delivery.decide({
              promptLive: binding.turnCompletion !== undefined,
              reusable: !binding.needsReconstruction && !binding.ompCompactionInvalidated && !binding.abortRequested,
              prefixIntact,
              newUserRequest,
              arriving,
              images: binding.initialize.agentCapabilities?.promptCapabilities?.image === true,
            });
          }
          private ompNormalizeAssistantForBoundary(message: Context["messages"][number]): Context["messages"][number] {
            if (message.role !== "assistant") return message;
            const raw: unknown = Reflect.get(message, "content");
            const blocks = typeof raw === "string" ? [{ type: "text", text: raw }]
              : Array.isArray(raw) ? raw : [];
            const filtered = blocks.flatMap(normalizeBoundaryContentBlock);
            return {
              ...message,
              role: "assistant",
              provider: "antigravity-acp-provider",
              model: "",
              content: filtered.length ? filtered : [{ type: "text", text: "" }],
            };
          }
          private ompAssistantMatches(binding: Pick<Binding, "expectedAssistantFingerprint" | "ompExpectedAssistantNormalized">, message: Context["messages"][number] | undefined): boolean {
            if (!message || message.role !== "assistant" || !binding.expectedAssistantFingerprint) return false;
            if (this.ompMessageFingerprint(message) === binding.expectedAssistantFingerprint) return true;
            // Older checkpoints predate the normalized fingerprint. Without a
            // trusted expected value, never compare a message with itself.
            if (!binding.ompExpectedAssistantNormalized) return false;
            return this.ompMessageFingerprint(this.ompNormalizeAssistantForBoundary(message)) === binding.ompExpectedAssistantNormalized;
          }

	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly authReplayedWriters = new WeakSet<PiEventWriter>();
	private readonly resolvedBindings = new Set<Binding>();
	private readonly retainedDelivery = new Map<string, { entries: readonly DeliveryEntry[]; contextCount: number; contextFingerprint: string }>();
	private disposed = false;
	private closePromise: Promise<void> | undefined;
	private bindingEpoch = 0;
	private readonly activeConnections = new Set<AntigravityAcpConnection>();
	private readonly queues = new Map<string, Promise<void>>();
	// A clean checkpoint can outlive its process while the queue drains.
	private readonly ompCompletedAdmissions = new Map<string, CompletedTurnAdmission>();
	private modeChanges = Promise.resolve();

	private readonly connectionFactory: AntigravityConnectionFactory;
	private readonly ensureAgent: boolean;
	private readonly sessionStore: AcpSessionStore | undefined;
	private readonly metrics = new RuntimeMetrics();
	private permissionMode: PermissionMode;
	private readonly ompRelayThresholdMs: number | undefined;
	private quotaCache: AntigravityQuotaSnapshot | undefined;
	private quotaCacheOwner: string | undefined;
	private readonly quotaInFlights = new Set<OmpQuotaRequest>();
	private readonly quotaRefreshGraceMs: number;
	private readonly waitForQuotaRefresh: (signal: AbortSignal, delayMs: number) => Promise<void>;

	constructor(
		connectionFactory?: AntigravityConnectionFactory,
		permissionMode: PermissionMode = "yolo",
		sessionStore?: AcpSessionStore,
		relayThresholdMs?: number,
		quotaRefreshGraceMs = 1_500,
		quotaRefreshDelay?: (signal: AbortSignal, delayMs: number) => Promise<void>,
	) {
		if (!Number.isSafeInteger(quotaRefreshGraceMs) || quotaRefreshGraceMs < 0 || quotaRefreshGraceMs > 60_000) {
			throw new Error("quotaRefreshGraceMs must be an integer between 0 and 60000");
		}
		this.ompRelayThresholdMs = relayThresholdMs;
		this.quotaRefreshGraceMs = quotaRefreshGraceMs;
		this.waitForQuotaRefresh = quotaRefreshDelay ?? defaultQuotaRefreshDelay;
		this.connectionFactory = connectionFactory ?? ((options) => new AntigravityAcpConnection(options));
		this.ensureAgent = connectionFactory === undefined;
		this.permissionMode = permissionMode;
		this.sessionStore = sessionStore ?? (this.ensureAgent ? new AcpSessionStore() : undefined);
	}

	stream(model: AntigravityModel, context: Context, options: OmpStreamOptions = {}): PiEventWriter {
		const writer = new PiEventWriter(model);
		// ACP has no mid-conversation system-message API. Replay Pi's prompt/tool
		// deltas into a checkpoint; its fingerprint invalidates stale warm sessions.
		try {
			const transcript = collapseSystemMessages(normalizeContext(context));
			const resolvedContext: Context = {
				messages: transcript.messages,
				systemPrompt: getCurrentSystemPrompt(transcript.messages),
				tools: getCurrentTools(transcript.messages),
			};
			// The fingerprint hint depends on the routed instruction channel, so
			// each run path sets it once the binding's routing is known.
			const route = resolveSessionRoute(options.sessionId, options.parentSessionId);
			const dispatch = route.kind === "shadow"
				? this.runShadow(route, model, resolvedContext, options, writer)
				: this.runQueued(model, resolvedContext, options, writer);
			void dispatch.catch((error: unknown) => {
				if (error instanceof AcpAuthReplay) {
					const replay = route.kind === "shadow"
						? this.runShadow(route, model, resolvedContext, options, writer)
						: this.runQueued(model, resolvedContext, options, writer);
					void replay.catch((retryError: unknown) => {
						writer.fail(retryError, options.signal?.aborted === true || isAbort(retryError));
					});
					return;
				}
				writer.fail(error, options.signal?.aborted === true || isAbort(error));
			});
		} catch (error) {
			writer.fail(error, options.signal?.aborted === true || isAbort(error));
		}
		return writer;
	}

	async discoverModels(apiKey: string | undefined, signal?: AbortSignal): Promise<AcpModelInfo[]> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (signal?.aborted) throw abortError();
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		if (signal?.aborted) throw abortError();
		this.assertEpoch(epoch);
		const connection = this.createConnection({
			cwd: process.cwd(),
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
		});
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const session = await connection.newSession(process.cwd(), signal);
			try { this.assertEpoch(epoch); return sessionModels(session)?.availableModels ?? []; } finally { await connection.discardSession?.(session.sessionId); }
		} finally {
			await connection.close();
		}
	}

	async quota(apiKey: string | undefined, signal?: AbortSignal): Promise<AntigravityQuotaSnapshot> {
		this.assertActive();
		if (signal?.aborted) throw abortError();
		const owner = apiKey === undefined ? "managed" : `key:${createHash("sha256").update(apiKey).digest("hex")}`;
		if (this.quotaCacheOwner === owner && this.quotaCache && Date.now() - this.quotaCache.at < 60_000) return this.quotaCache;
		const epoch = this.bindingEpoch;
		let request = [...this.quotaInFlights].find(candidate => candidate.epoch === epoch && candidate.owner === owner && !candidate.controller.signal.aborted);
		if (!request) {
			const controller = new AbortController();
			let created!: OmpQuotaRequest;
			const snapshot = this.ompFetchQuota(apiKey, controller.signal).then(value => {
				if (this.bindingEpoch === epoch && !this.disposed && !controller.signal.aborted) {
					this.quotaCache = value;
					this.quotaCacheOwner = owner;
				}
				return value;
			}).finally(() => { this.quotaInFlights.delete(created); });
			created = { epoch, owner, controller, subscribers: 0, snapshot };
			this.quotaInFlights.add(created);
			request = created;
		}
		const active = request;
		active.subscribers++;
		const { promise, resolve, reject } = Promise.withResolvers<AntigravityQuotaSnapshot>();
		let subscribed = true;
		const finish = (settle: () => void, cancel: boolean) => {
			if (!subscribed) return;
			subscribed = false;
			active.subscribers--;
			signal?.removeEventListener("abort", onAbort);
			settle();
			if (cancel && active.subscribers === 0) active.controller.abort();
		};
		const onAbort = () => finish(() => reject(abortError()), true);
		signal?.addEventListener("abort", onAbort, { once: true });
		if (signal?.aborted) onAbort();
		active.snapshot.then(value => finish(() => resolve(value), false), error => finish(() => reject(error), false));
		return promise;
	}

	// A separate short-lived process never races a user's warm ACP session.
	private async ompFetchQuota(apiKey: string | undefined, signal: AbortSignal): Promise<AntigravityQuotaSnapshot> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		if (signal.aborted) throw abortError();
		this.assertEpoch(epoch);
		let sessionId: string | undefined;
		let text = "";
		const quotaCwd = quotaWorkingDirectory();
		const quotaOptions = { cwd: quotaCwd, ompPurpose: "quota" as const };
		const connection = this.createConnection({
			...quotaOptions,
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
			promptIdleTimeoutMs: 30_000,
			handlers: {
				onUpdate: ({ sessionId: id, update }) => {
					if (id === sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text;
				},
				onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
			},
		});
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const session = await connection.newSession(quotaCwd, signal);
			sessionId = session.sessionId;
			this.assertEpoch(epoch);
			const currentModel = sessionModels(session)?.currentModelId;
			if (currentModel) {
				await connection.setModel(sessionId, currentModel, signal);
				this.assertEpoch(epoch);
			}
			const advertised = "waitForUsageCommand" in connection && typeof connection.waitForUsageCommand === "function" && await connection.waitForUsageCommand(sessionId, 20_000, signal);
			if (signal.aborted) throw abortError();
			if (!advertised) {
				throw new Error("Antigravity /usage was not advertised by this ACP runtime. No model prompt was sent.");
			}
			if (signal.aborted) throw abortError();
			const request = { sessionId, prompt: [{ type: "text" as const, text: "/usage" }] };
			const response = await ("promptWithoutUsageDeltas" in connection && typeof connection.promptWithoutUsageDeltas === "function" ? connection.promptWithoutUsageDeltas(request, signal) : connection.prompt(request, signal));
			if (response.stopReason !== "end_turn") {
				throw new AntigravityAcpError("protocol", `Antigravity /usage stopped with reason ${response.stopReason}; its partial quota response was not parsed`);
			}
			if (signal.aborted) throw abortError();
			return parseUsageQuota(text);
		} finally {
			try { if (sessionId) await connection.discardSession?.(sessionId); } finally {
				// A short-lived quota connection may be completing an OAuth refresh
				// after the response lands. Preserve that window before shutting its
				// process down, but never delay an explicitly cancelled caller.
				try {
					if (!signal.aborted && this.quotaRefreshGraceMs > 0) {
						await this.waitForQuotaRefresh(signal, this.quotaRefreshGraceMs);
					}
				} finally {
					// Cancellation can race with the refresh delay's abort rejection.
					// Never let that rejection skip closing the short-lived connection.
					await connection.close();
				}
			}
		}
	}

	async loginGoogle(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: ManualGoogleLoginInteraction,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		this.assertEpoch(epoch);
		const useManualOAuth = manualInteraction !== undefined && shouldUseHeadlessOAuth();
		const relay = useManualOAuth ? new HeadlessOAuthRelay() : undefined;
		const connection = this.createConnection({
			cwd: process.cwd(),
			...(relay ? { env: relay.env } : {}),
		});
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			const method = initialize.authMethods?.find((candidate) =>
				/log\s*in\s+with\s+google|google\s+account|oauth-personal/iu.test(
					`${candidate.id} ${candidate.name}`,
				),
			);
			if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise Google login");
			const authentication = connection.authenticate(
				{ methodId: method.id },
				signal,
				relay ? 10 * 60_000 : undefined,
			);
			void authentication.catch(() => undefined);
			if (relay && manualInteraction) {
				const captured = await raceAuthentication(relay.waitForAuthorization(signal), authentication);
				if (captured.authenticated) {
					onProgress?.("Antigravity reused the saved Google login.");
				} else {
					const instructions =
						"Open this URL in a browser on your local machine. After Google redirects to localhost, the page may fail to load; copy the complete localhost URL from the browser address bar and paste it below.";
					manualInteraction.showAuthorizationUrl(captured.value.url, instructions);
					const promptController = new AbortController();
					let entered: Awaited<ReturnType<typeof raceAuthentication<string>>>;
					try {
						entered = await raceAuthentication(
							manualInteraction.promptForCallback(promptController.signal),
							authentication,
						);
					} catch (error) {
						promptController.abort();
						throw error;
					}
					if (entered.authenticated) {
						promptController.abort();
					} else {
						await relay.forwardCallback(entered.value, captured.value, signal);
					}
				}
			}
			await authentication;
			this.assertEpoch(epoch);
			const session = await connection.newSession(process.cwd(), signal);
			try { this.assertEpoch(epoch); } finally { await connection.discardSession?.(session.sessionId); }
			this.assertEpoch(epoch);
		} finally {
			relay?.dispose();
			await connection.close();
		}
	}

	async verifyApiKey(
		apiKey: string,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		this.assertEpoch(epoch);
		const connection = this.createConnection({
			cwd: process.cwd(),
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
		});
		try {
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const session = await connection.newSession(process.cwd(), signal);
			try { this.assertEpoch(epoch); } finally { await connection.discardSession?.(session.sessionId); }
			this.assertEpoch(epoch);
		} finally {
			await connection.close();
		}
	}

	async authHealth(apiKey?: string): Promise<AntigravityAuthHealth & { networkValid?: boolean; error?: string }> {
		const local = inspectAntigravityAuth();
		try {
			await this.discoverModels(apiKey ?? (hasUsableLocalAuth(local) ? MANAGED_AUTH_MARKER : undefined));
			return { ...local, networkValid: true };
		} catch (error) {
			return { ...local, networkValid: false, error: errorMessage(error) };
		}
	}

	async logout(options: { clearSharedState?: boolean } = {}): Promise<void> {
		this.disposed = true;
		this.quotaCache = undefined;
		this.quotaCacheOwner = undefined;
		await this.closeBindings();
		// closeBindings is intentionally best-effort for shutdown, but logout
		// must not clear credentials while a surviving server can rewrite them.
		if ([...this.activeConnections].some(connection => connection.process.alive)) {
			throw new AntigravityAcpError(
				"process_exit",
				"Antigravity ACP is still running; credentials were not removed. Close it and retry logout.",
			);
		}
		if (options.clearSharedState === false) return;
		await this.sessionStore?.clear();
		clearAntigravityCredentials();
	}

	setPermissionMode(mode: PermissionMode): Promise<void> {
		const change = this.modeChanges.then(async () => {
			this.assertActive();
			this.permissionMode = mode;
			await Promise.all([...this.resolvedBindings].map(async (binding) => {
				if (binding.mode === mode && this.confirmedMode(binding) === mode) return;
				// The fork publication barrier checks both the source and candidate
				// after draining modeChanges. Never invalidate the disk owner here.
				if (binding.ompForkPreparing) return;
				// A side channel cannot update its policy in place; it rebuilds on
				// the next question instead of prompting under a stale mode.
				if (binding.route.kind === "shadow") { await this.invalidateBinding(binding); return; }
				// Never change policy under an executing turn or leave an unsupported session alive.
				if (!binding.turnCompletion && supportsMode(binding.connection.getSessionState(binding.session.sessionId), mode)) {
					try {
						await binding.connection.setMode(binding.session.sessionId, mode);
						if (this.confirmedMode(binding) === mode) { binding.mode = mode; return; }
					} catch { /* Close below; the next turn must negotiate again. */ }
				}
				await this.invalidateBinding(binding);
			}));
		});
		this.modeChanges = change.catch(() => undefined);
		return change;
	}

	getPermission(requestId: string): PermissionView | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.permission?.id === requestId) return permissionView(binding.permission);
		}
		return undefined;
	}

	async snapshot(includeStderr = false): Promise<RuntimeSnapshot> {
		const entries = [...this.bindings.entries()];
		const processes = await Promise.all(
			entries.map(async ([key, pending]) => {
				const binding = await pending;
				const pid = binding.connection.process.pid;
				return {
					key,
					role: binding.route.kind,
					...(binding.shadow ? { shadow: { kind: binding.shadow.kind, ...(binding.shadow.kind === "clean" ? { absorbed: binding.shadow.absorbed } : {}) } } : {}),
					...(pid === undefined ? {} : { pid }),
					generation: binding.connection.process.generation,
					sessionId: binding.session.sessionId,
					modelId: binding.modelId,
					confirmedPermissionMode: binding.mode,
					omittedTools: binding.omittedTools,
					alive: binding.connection.process.alive,
					waitingForPermission: binding.permission !== undefined,
					waitingForTools: binding.pendingTools.size,
					agentVersion: binding.initialize.agentInfo?.version,
					mcpHttp: binding.initialize.agentCapabilities?.mcpCapabilities?.http === true,
					restored: binding.restored,
					ignoredStdoutNoiseLines: binding.connection.process.ignoredStdoutNoiseLines,
					...(includeStderr ? { stderrTail: binding.connection.process.stderrTail } : {}),
				};
			}),
		);
		return {
			bindings: processes.length,
			permissionMode: this.permissionMode,
			metrics: this.metrics.snapshot(),
			processes,
		};
	}

	close(): Promise<void> {
		this.disposed = true;
		return this.closePromise ??= this.closeBindings();
	}

	private async closeBindings(): Promise<void> {
		for (const request of this.quotaInFlights) request.controller.abort();
		// A main queue owns the lease before its prompt becomes active. Include
		// queues whose binding has already been removed by a child exit.
		const closingTurns = [...this.queues.values()];
		for (const binding of this.resolvedBindings) {
			if (binding.ompForkInvalidation) await binding.ompForkInvalidation;
		}
		for (const binding of this.resolvedBindings) {
			if (binding.route.kind === "shadow" && binding.turnCompletion) closingTurns.push(binding.turnCompletion);
		}
 const ephemeralBindings = [...this.resolvedBindings].filter(binding => !binding.piSessionId);
 await Promise.allSettled(ephemeralBindings.map(async binding => await this.discardBindingSession(binding)));
		this.bindingEpoch += 1;
		const pending = [...this.bindings.values()];
		this.bindings.clear();
		for (const binding of this.resolvedBindings) {
			cancelPermission(binding);
			cancelPiTools(binding, "Provider shut down before Pi returned the tool result");
		}
		this.resolvedBindings.clear();
		this.retainedDelivery.clear();
		this.ompCompletedAdmissions.clear();
		// Includes authentication/discovery and sessions still initializing, not just warm bindings.
		await Promise.allSettled([...this.activeConnections].map((connection) => connection.close()));
		await Promise.allSettled(
			pending.map(async (binding) => {
				const value = await binding;
				await Promise.allSettled([
					value.connection.close(),
					value.bridge?.close() ?? Promise.resolve(),
				value.relayBridge?.close() ?? Promise.resolve(),
				]);
			}),
		);
		await Promise.allSettled(closingTurns);
		await Promise.allSettled(pending.map(async value => (await value).ompReleaseLease?.()));
		try { await this.sessionStore?.flush?.(); } finally { this.ompSystemMemo.clear(); this.ompToolsMemo.clear(); }
	}

	private classifyPreEnqueueRebuild(
		binding: Binding, acpModelId: string, tools: NonNullable<Context["tools"]>, ompContinuation: boolean,
	): MainRebuildReason | undefined {
		if (binding.ompCompactionInvalidated) return "compaction-invalidated";
		if (binding.cwd !== process.cwd()) return "cwd-changed";
		if (binding.turnCompletion && binding.modelId !== acpModelId) return "model-changed";
		if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== this.permissionMode) return "mode-changed";
		if (!ompContinuation && !this.ompCanSyncTools(binding, tools)) return "tools-incompatible";
	}

	private classifyMainRebuild(
		binding: Binding, context: Context, tools: NonNullable<Context["tools"]>, ompRetryResend: boolean, prefixFingerprint: string,
	): MainRebuildReason | undefined {
		if (binding.ompCompactionInvalidated) return "compaction-invalidated";
		if (binding.cwd !== process.cwd()) return "cwd-changed";
		if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== this.permissionMode) return "mode-changed";
		if (!this.ompCanSyncTools(binding, tools)) return "tools-incompatible";
		if (binding.needsReconstruction) return "needs-reconstruction";
		if (binding.instructionsFingerprint !== undefined && binding.instructionsFingerprint !== instructionFingerprint(context)) return "instructions-changed";
		return this.classifyHistoryBoundary(binding, context, ompRetryResend, prefixFingerprint === binding.historyFingerprint);
	}

	private classifyHistoryBoundary(binding: Binding, context: Context, retryResend: boolean, prefixMatches: boolean): MainRebuildReason | undefined {
		const next = context.messages[binding.messageCount];
		if (binding.expectedAssistantFingerprint && next?.role === "assistant" && !this.ompAssistantMatches(binding, next)) return "assistant-mismatch";
		if ((binding.ompExpectedAssistantHasOutput || binding.ompCancelledCheckpoint && binding.ompCancelledHadOutput) &&
			next?.role !== "assistant" && !retryResend) return "assistant-missing";
		if (context.messages.length < binding.messageCount) return "history-shortened";
		if (!prefixMatches) return "prefix-mismatch";
	}

	private ompEvaluateForkRecovery(
		binding: Binding, context: Context, reason: MainRebuildReason, setup: BindingInstructions,
	): MainForkDecision {
		const skip = { kind: "not-applicable" } as const;
		if (!binding.piSessionId || !binding.ompCancelledCheckpoint || isCompactionSummaryRoutingId(binding.route.routingId)) return skip;
		const fallback = (reason: ForkFallbackReason): ForkFallback => ({ kind: "fallback", reason });
		if (reason === "instructions-changed" && !binding.ompReplaceableSystemPrompt) {
			return fallback(binding.ompCancelledHadOutput ? "had-output" : "policy-incompatible");
		}
		if (reason !== "prefix-mismatch" && reason !== "history-shortened" && reason !== "assistant-missing") return skip;
		if (binding.ompCancelledHadOutput) return fallback("had-output");
		if (reason === "history-shortened") return fallback("suffix-mismatch");
		if (reason === "assistant-missing") return fallback("assistant-mismatch");
		if (binding.ompCompactionCompletedRev > binding.ompCompactionAppliedRev) return fallback("compaction-pending");
		if (binding.delivery.open().length) return fallback("open-delivery");
		const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		const transport = routed.process;
		if (!supportsTargetedSessionFork(binding.initialize) || !routed.forkSession ||
			(transport.shared && routed.hasCleanupRegistry?.() && (!routed.protectSupersededSharedSession ||
				!("upstreamPid" in transport) || typeof transport.upstreamPid !== "number" ||
				!Number.isSafeInteger(transport.upstreamPid) || transport.upstreamPid <= 1))) {
			return fallback("unsupported");
		}
		const evidence = binding.ompForkEvidence;
		if (evidence?.kind !== "cancelled-base") return fallback("no-checkpoint");
		const { base } = evidence;
		const messages = context.messages;
		if (messages.length !== base.messageCount + 2 || messages.at(-1)?.role !== "user") return fallback("suffix-mismatch");
		if (!this.ompAssistantMatches({ expectedAssistantFingerprint: base.expectedAssistantFingerprint,
			ompExpectedAssistantNormalized: base.expectedAssistantNormalized }, messages[base.messageCount])) return fallback("assistant-mismatch");

		// A v2 fork installs the incoming policy, so compare against that policy
		// while proving every non-system message against the pre-cancel boundary.
		const baseline: CommittedBaselineView = {
			...binding.ompForkBaseRebase, messageCount: base.messageCount, historyFingerprint: base.historyFingerprint,
			ompConversationFingerprint: base.conversationFingerprint, expectedAssistantFingerprint: base.expectedAssistantFingerprint,
			instructionsFingerprint: binding.ompReplaceableSystemPrompt ? setup.fingerprint : binding.instructionsFingerprint,
			needsReconstruction: binding.needsReconstruction, ompInvalidated: binding.ompInvalidated,
		};
		const { prefix, prefixFingerprint, systemDeltaAccepted, rebase } = this.ompEvaluateCommittedPrefix(baseline, context);
		const exact = prefixFingerprint === base.historyFingerprint;
		if (!exact && !systemDeltaAccepted && !rebase.matched) {
			return { kind: "fallback", reason: "prefix-mismatch", firstMismatch: rebase.firstMismatch };
		}
		return { kind: "eligible", proof: {
			evidence, prefix, prefixFingerprint, includeSystemPrompt: binding.ompReplaceableSystemPrompt,
			matchKind: exact ? "exact" : systemDeltaAccepted ? "system-delta" : "rebase",
			conversationFingerprint: rebase.matched ? this.ompMessagesFingerprint(prefix.filter(m => m.role !== "system")) : base.conversationFingerprint,
			unseenStart: base.messageCount + 1,
		} };
	}

	private async ompTryAdoptFork(
		binding: Binding, proof: ForkBaseProof, model: AntigravityModel, tools: NonNullable<Context["tools"]>,
		setup: BindingInstructions, signal: AbortSignal | undefined, epoch: number,
	): Promise<MainForkOutcome> {
		const connection = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		const parent = binding.session.sessionId;
		const revision = binding.ompCompactionCompletedRev;
		const owner = this.bindings.get(binding.key);
		const assertOwner = () => {
			this.assertEpoch(epoch);
			if (signal?.aborted) throw abortError();
			if (!owner || this.bindings.get(binding.key) !== owner || binding.ompInvalidated || !isConnectionUsable(connection)) {
				throw new AntigravityAcpError("protocol", "ACP fork lost the source session");
			}
		};
		let candidate: string | undefined;
		const compacted = () => binding.ompCompactionCompletedRev !== revision ||
			(candidate !== undefined && binding.ompCompactedCandidates?.has(candidate));
		let child: AcpNewSessionResponse | undefined;
		let protectedParent = false;
		let publishing = false;
		binding.ompForkPreparing = true;
		binding.ompHotReplacingInstructions = true;
		try {
			assertOwner();
			this.ompSyncTools(binding, tools);
			if (proof.includeSystemPrompt) connection.setOmpSystemInstructions?.(setup.text);
			try {
				child = await connection.forkSession({ sessionId: parent, cwd: binding.cwd, mcpServers: [...binding.mcpServers],
					messageId: proof.evidence.messageId, includeSystemPrompt: proof.includeSystemPrompt }, signal);
				candidate = child.sessionId;
				assertOwner();
				if (compacted()) return { kind: "fallback", reason: "compaction-pending" };
				if (!supportsMode(child, binding.mode)) return { kind: "fallback", reason: "mode-failed" };
				if (sessionModes(child)?.currentModeId !== binding.mode) await connection.setMode(child.sessionId, binding.mode, signal);
			} catch (error) {
				if (error instanceof AcpForkSetupError) candidate = error.childSessionId;
				assertOwner();
				if (isAbort(error) || (error instanceof AntigravityAcpError && error.code !== "protocol")) throw error;
				return { kind: "fallback", reason: compacted() ? "compaction-pending" : child ? "mode-failed" : "rpc-failed" };
			}
			if (connection.process.shared && connection.hasCleanupRegistry?.()) {
				await connection.protectSupersededSharedSession!(parent);
				protectedParent = true;
			}
			// This is the last await before publishing. A policy change can be
			// chained while either the lease or a previous mode change is pending.
			for (;;) {
				const pending = this.modeChanges;
				await pending;
				if (pending === this.modeChanges) break;
			}
			assertOwner();
			this.assertDispatchReady(binding);
			if (compacted()) return { kind: "fallback", reason: "compaction-pending" };
			if (sessionModes(connection.getSessionState(child.sessionId))?.currentModeId !== binding.mode) {
				return { kind: "fallback", reason: "mode-failed" };
			}
			publishing = true;
			await this.ompPublishFork(binding, proof, child, model, setup);
			assertOwner();
			this.assertDispatchReady(binding);
			return { kind: "adopted", unseenStart: proof.unseenStart };
		} finally {
			binding.ompForkPreparing = false;
			binding.ompHotReplacingInstructions = false;
			binding.ompCompactedCandidates = undefined;
			if (!publishing) {
				if (protectedParent) await this.ompReleaseUnusedProtection(connection, parent);
				if (candidate) await this.ompDiscardFork(connection, candidate);
				assertOwner();
			}
		}
	}

	private async ompReleaseUnusedProtection(connection: OmpRoutedConnection, parent: string): Promise<void> {
		// SessionCleanup queues the release intent before acquiring its lock.
		// A deferred release must not strand the child or mask the primary error.
		try { await connection.releaseSupersededSharedLease?.(parent); } catch { /* Retried by the cleanup ledger. */ }
	}

	private async ompDiscardFork(connection: AntigravityAcpConnection, id: string): Promise<void> {
		await connection.closeSupersededSession?.(id);
		await connection.discardSession?.(id);
	}

	private async ompPublishFork(binding: Binding, proof: ForkBaseProof, child: AcpNewSessionResponse,
		model: AntigravityModel, setup: BindingInstructions): Promise<void> {
		const connection = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		const parent = binding.session.sessionId;
		const { base, messageId } = proof.evidence;
		const rebase = binding.ompForkBaseRebase;
		// Snapshot only the projection changed below. Never roll back concurrent
		// ownership, process or compaction signals by copying the whole binding.
		const projection = {
			session: child, ompCompletedModelId: base.acpModelId,
			modelId: sessionModels(connection.getSessionState(child.sessionId))?.currentModelId ?? "",
			messageCount: base.messageCount, historyFingerprint: proof.prefixFingerprint,
			ompConversationFingerprint: proof.conversationFingerprint, expectedAssistantFingerprint: base.expectedAssistantFingerprint,
			ompExpectedAssistantNormalized: base.expectedAssistantNormalized, ompExpectedAssistantHasOutput: true,
			ompCancelledCheckpoint: false, ompCancelledHadOutput: false, ompToolsRefreshPending: false, ompRestoredInstructionDelta: false,
			instructionsFingerprint: proof.includeSystemPrompt ? setup.fingerprint : binding.instructionsFingerprint,
			ompForkUnconfirmed: true, ompForkEvidence: { kind: "completed", messageId }, ompForkBaseRebase: undefined,
			ompImageCheckpoint: rebase?.ompImageCheckpoint,
			ompPrunedCheckpoint: !rebase || proof.matchKind === "exact" ? rebase?.ompPrunedCheckpoint :
				capturePrunedHistoryCheckpoint(proof.prefix, message => this.ompMessageFingerprint(message)),
		} satisfies Partial<Binding>;
		const previous = Object.fromEntries(Object.keys(projection).map(key => [key, Reflect.get(binding, key)]));
		const rollback = async () => {
			Object.assign(binding, previous);
			await this.ompReleaseUnusedProtection(connection, parent);
			await this.ompDiscardFork(connection, child.sessionId);
		};
		const retire = async () => {
			await connection.closeSupersededSession?.(parent);
			await connection.retireForReplacement?.(binding.key, parent);
		};
		Object.assign(binding, projection);
		connection.setOmpContextWindow?.(child.sessionId, model.contextWindow);
		this.clearServerManagedContext(binding);
		let result: Persistence;
		try {
			result = await this.persistBinding(binding);
		} catch (error) {
			// A lock release error may follow a successful atomic rename. If
			// ownership is ambiguous, dropping the transport is the only safe act.
			const stored = await this.sessionStore?.get(binding.piSessionId!).catch(() => undefined);
			if (stored?.acpSessionId === parent) await rollback();
			else if (stored?.acpSessionId === child.sessionId) await retire();
			throw error;
		}
		if (!result.persisted) await rollback();
		else {
			await retire();
			if (!result.retained) await this.ompDiscardFork(connection, child.sessionId);
		}
		if (!result.persisted || !result.retained) throw new AntigravityAcpError("protocol", "ACP fork checkpoint was not retained");
	}
	private async ompTryHotReplaceInstructions(
		binding: Binding,
		context: Context,
		prefix: Context["messages"],
		prefixFingerprint: string,
		instructions: BindingInstructions | undefined,
		signal: AbortSignal | undefined,
		epoch: number,
		onBeforeResume: () => void,
	): Promise<HotReplaceOutcome> {
		if (!isConnectionUsable(binding.connection) || binding.ompInvalidated) {
			throw new AntigravityAcpError("protocol", "ACP session closed before instruction replacement");
		}
		const conversationMatches = prefixFingerprint === binding.historyFingerprint ||
			(binding.ompConversationFingerprint !== undefined && prefix.some(message => message.role === "system") &&
				this.ompMessagesFingerprint(prefix.filter(message => message.role !== "system")) === binding.ompConversationFingerprint);
		const rebase = conversationMatches ? NO_HISTORY_REBASE :
			this.ompMatchRebaseHistory(binding, context, prefix, prefixFingerprint, false, true);
		const prefixMatches = conversationMatches || rebase.matched;
		const retry = prefixMatches && binding.messageCount > 0 && context.messages.length === binding.messageCount;
		const reason = this.classifyHistoryBoundary(binding, context, retry, prefixMatches);
		if (reason) return { status: "skipped", reason, firstMismatch: rebase.firstMismatch };
		const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		if (instructions) routed.setOmpSystemInstructions?.(instructions.text);
		routed.setOmpProjectedToolNames?.(binding.bridge?.projectedToolNames ?? []);
		onBeforeResume();
		binding.ompHotReplacingInstructions = true;
		let resumedSuccessfully = false;
		try {
			const resumed = await binding.connection.resumeSession(
				binding.session.sessionId,
				binding.cwd,
				[...binding.mcpServers],
				signal,
			);
			resumedSuccessfully = true;
			this.assertEpoch(epoch);
			if (!isConnectionUsable(binding.connection) || binding.ompInvalidated) {
				throw new AntigravityAcpError("protocol", "ACP session closed during instruction replacement");
			}
			await this.modeChanges;
			this.assertEpoch(epoch);
			const resumedSession: AcpNewSessionResponse = { sessionId: binding.session.sessionId, ...resumed };
			const mode = this.permissionMode;
			if (!supportsMode(resumedSession, mode)) return { status: "mode-failed" };
			if (sessionModes(resumedSession)?.currentModeId !== mode) {
				await binding.connection.setMode(binding.session.sessionId, mode, signal);
			}
			this.assertEpoch(epoch);
			if (this.confirmedMode(binding) !== mode || mode !== this.permissionMode || binding.ompInvalidated) return { status: "mode-failed" };
			binding.modelId = sessionModels(binding.connection.getSessionState(binding.session.sessionId))?.currentModelId ?? binding.modelId;
			return { status: "replaced", session: resumedSession, rebased: rebase.matched };
		} catch (error) {
			// A closed transport cannot reject the resume definitively. Keep the
			// clean checkpoint for a fresh connection rather than rebuilding here.
			if (this.disposed || signal?.aborted || isAbort(error) || epoch !== this.bindingEpoch ||
				binding.ompInvalidated || !isConnectionUsable(binding.connection)) throw error;
			if (resumedSuccessfully || this.confirmedMode(binding) !== this.permissionMode || binding.mode !== this.permissionMode) {
				return { status: "mode-failed" };
			}
			return { status: "failed" };
		} finally {
			binding.ompHotReplacingInstructions = false;
		}
	}

	private recordMainRebuild(
		binding: Binding, reason: MainRebuildReason, incomingCount: number, firstMismatch?: PrefixMismatchInfo, forkFallback?: ForkFallbackReason,
	): void {
		const previousCount = binding.messageCount || binding.pendingContextCount;
		if (!previousCount && !binding.restored) return;
		this.recordRebuild({
			routeKind: "main", reason, previousCount, incomingCount, restored: binding.restored,
			...(forkFallback ? { forkFallback } : {}),
			...(reason === "prefix-mismatch" ? { checkpointAvailable: Boolean(binding.ompPrunedCheckpoint), firstMismatch } : {}),
		});
	}

	private recordRebuild(event: RebuildDiagnosticEvent): void {
		if (process.env.OMP_ACP_TRACE !== "1") return;
		try {
			const projected = projectRebuildDiagnosticEvent(event);
			if (projected) console.error("[ACP rebuild]", JSON.stringify(projected));
		} catch { /* Trace output must not interrupt reconstruction. */ }
	}

	private ompFindLiveBinding(key: string): Binding | undefined {
		for (const binding of this.resolvedBindings) {
			if (binding.route.kind === "main" && binding.key === key && !binding.ompInvalidated) return binding;
		}
	}

	hasWarmServerManagedContext(
		sessionId: string, catalogModelId: string, cwd: string, wireMode: PermissionMode,
		scope?: OmpProviderSessionState,
	): boolean {
		const binding = this.ompFindLiveBinding(`sid:${sessionId}`);
		if (this.disposed || !binding?.connection.process.alive || binding.needsReconstruction ||
			binding.ompCompactionInvalidated || binding.ompCancelledCheckpoint ||
			binding.ompCatalogModelId !== catalogModelId || binding.cwd !== cwd ||
			binding.mode !== wireMode || this.confirmedMode(binding) !== wireMode) return false;
		if (scope && binding.serverManagedObserver?.scope !== scope) return false;
		if (binding.permission || binding.pendingTools.size > 0) return binding.lastToolBoundaryUsageSource === "server";
		return !binding.ompInFlight && binding.messageCount > 0 && binding.lastCommittedContextTokensSource === "server";
	}

	private startUsageBoundary(binding: Binding): void {
		const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		binding.boundaryUsageRev = routed.getContextUsageRevision?.(binding.session.sessionId) ?? 0;
		binding.lastToolBoundaryUsageSource = "none";
	}

	private yieldToolBoundary(binding: Binding): void {
		const writer = binding.writer;
		if (!writer || writer.finished) return;
		const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		const tokens = routed.getFreshContextTokens?.(binding.session.sessionId, binding.boundaryUsageRev);
		if (tokens !== undefined && Number.isSafeInteger(tokens) && tokens > 0) {
			writer.noteServerContextTokens(tokens);
			binding.lastToolBoundaryUsageSource = "server";
		}
		writer.done("toolUse");
	}

	private clearServerManagedContext(binding: Binding): void {
		const { serverManagedObserver: observer, piSessionId } = binding;
		binding.lastCommittedContextTokensSource = undefined;
		binding.lastToolBoundaryUsageSource = "none";
		if (observer && piSessionId) observer.clearServerManagedMark(piSessionId);
	}

	private ompSelectAdmissionBaseline(
		live: Binding | undefined, snapshot: CompletedTurnAdmission | undefined,
	): CommittedBaselineView | undefined {
		if (!live) return snapshot;
		// A restore of the same clean checkpoint has no rewrite proofs of its
		// own. Use the transient proof only for admission, not for dispatch.
		if (snapshot && live.restored && !live.ompCancelledCheckpoint && !live.needsReconstruction &&
			live.ompCompletedModelId === snapshot.ompCompletedModelId &&
			live.session.sessionId === snapshot.acpSessionId && live.messageCount === snapshot.messageCount &&
			live.historyFingerprint === snapshot.historyFingerprint) return snapshot;
		return live;
	}

	private async ompHandleActiveMainTurn(
		binding: Binding, model: AntigravityModel, context: Context, options: OmpStreamOptions,
		writer: PiEventWriter, acpModelId: string,
	): Promise<ActiveMainTurnOutcome> {
		const queue = { kind: "queue" } as const;
		if (binding.ompInvalidated) return queue;
		const promptLive = Boolean(binding.turnCompletion && binding.ompTerminalStopReason === undefined);
		const hasContinuation = binding.permission !== undefined || binding.pendingTools.size > 0;
		if (!promptLive && !hasContinuation) return queue;

		// A duplicate has not supplied a continuation result. Reject it before
		// rebasing the pending prefix or treating the missing result as a steer.
		if (promptLive && !binding.abortRequested &&
			binding.modelId === acpModelId && context.messages.length === binding.pendingContextCount) {
			const activeFingerprint = this.ompMessagesFingerprint(context.messages);
			if (activeFingerprint === binding.pendingContextFingerprint ||
				this.ompMatchRebaseHistory(binding, context, context.messages, activeFingerprint, true).matched ||
				this.ompMatchesSystemDelta(context, context.messages, binding.instructionsFingerprint, binding.pendingConversationFingerprint)) {
				throw new AntigravityAcpError("invalid_input", "ACP request/continuation is already in progress for this session");
			}
		}
		const tools = this.ompTurnTools(binding.route, context.tools);
		const pendingTurn = binding.ompPendingForkTurn;
		const settling = promptLive && pendingTurn?.explicitAbort && !hasContinuation && !binding.ompSeeding &&
			!binding.needsReconstruction && this.ompSafeCancelledBase(binding);
		const preEnqueueRebuild = this.classifyPreEnqueueRebuild(binding, settling ? binding.modelId : acpModelId,
			tools, Boolean(binding.turnCompletion) && hasContinuation);
		const invalidate = async (reason: MainRebuildReason, forkFallback?: ForkFallbackReason): Promise<ActiveMainTurnOutcome> => {
			this.recordMainRebuild(binding, reason, context.messages.length, undefined, forkFallback);
			await this.invalidateBinding(binding);
			return { kind: "queue", invalidatedReason: reason, invalidatedForkFallback: forkFallback };
		};
		if (preEnqueueRebuild) return invalidate(preEnqueueRebuild);
		if (settling) return queue;

		// A new or edited user request cannot resume the previous ACP prompt.
		const pendingPrefix = context.messages.slice(0, binding.pendingContextCount);
		const pendingFingerprint = this.ompMessagesFingerprint(pendingPrefix);
		this.ompRebaseHistory(binding, context, pendingPrefix, pendingFingerprint, true);
		const conversationFingerprint = this.ompMessagesFingerprint(pendingPrefix.filter(message => message.role !== "system"));
		const newUser = context.messages.findLastIndex(message => message.role === "user") >= binding.pendingContextCount;
		const prefixChanged = pendingFingerprint !== binding.pendingContextFingerprint;
		const conversationChanged = binding.pendingConversationFingerprint === undefined
			? prefixChanged : conversationFingerprint !== binding.pendingConversationFingerprint;
		if (newUser || conversationChanged) {
			const prefixMatches = context.messages.length >= binding.pendingContextCount &&
				(!prefixChanged || (conversationFingerprint === binding.pendingConversationFingerprint &&
					binding.instructionsFingerprint !== undefined && binding.instructionsFingerprint === instructionFingerprint(context)));
			// Only a streaming turn without parked tools or permissions can
			// finish normally in queue mode. Drain other steers before queuing.
			if (steerMode() === "queue" && promptLive && !hasContinuation && !binding.ompSeeding) {
				if (prefixMatches) binding.connection.muteSteerChunks?.(binding.session.sessionId);
			} else {
				const drained = prefixMatches && await drainCancelledTurn(binding, () => abortTurn(binding), options.signal);
				if (!drained || !binding.connection.process.alive || binding.needsReconstruction ||
					!binding.ompTerminalStopReason || !["cancelled", "end_turn", "max_turn_requests", "max_tokens"].includes(binding.ompTerminalStopReason)) {
					const reason = context.messages.length < binding.pendingContextCount ? "history-shortened" : "prefix-mismatch";
					const fallback = pendingTurn?.explicitAbort
						? binding.writer?.message.content.length ? "had-output" : "no-checkpoint" : undefined;
					return invalidate(prefixMatches ? "needs-reconstruction" : reason, prefixMatches ? undefined : fallback);
				} else {
					this.ompSyncTools(binding, tools);
					const prefix = context.messages.slice(0, binding.messageCount);
					this.ompCommitRebaseHistory(binding, prefix, this.ompMessagesFingerprint(prefix), false);
				}
				return queue;
			}
		}

		// A permission tool result resumes the still-running ACP prompt rather than
		// starting a second Antigravity turn.
		if (binding.permission) {
			const pending = binding.permission;
			const result = findPermissionResult(context, pending.id);
			if (!result) {
				cancelPermission(binding);
				return invalidate("needs-reconstruction");
			} else {
				await claimContinuation(binding, async () => {
				const continuationTurn = binding.turnCompletion;
				await this.noteContinuationInstructions(binding, context);
				if (!continuationTurn || binding.turnCompletion !== continuationTurn || binding.abortRequested ||
					options.signal?.aborted || !binding.connection.process.alive) throw abortError();
				binding.writer = writer;
				this.startUsageBoundary(binding);
				binding.ompUnabsorbedToolBoundary = false;
				binding.ompUnabsorbedToolBoundaryFingerprint = undefined;
				binding.ompUnabsorbedToolBoundaryNormalized = undefined;
				binding.pendingContextCount = context.messages.length;
				binding.pendingContextFingerprint = this.ompMessagesFingerprint(context.messages);
			binding.pendingConversationFingerprint = this.ompMessagesFingerprint(context.messages.filter(message => message.role !== 'system'));
				this.ompCaptureHistory(binding, context.messages, true);
				binding.permission = undefined;
				clearTimeout(pending.timer);
				binding.ompFallbackContextTokens = estimateContextTokens(context);
				if (
					!result.cancelled &&
					result.optionId &&
					pending.request.options.some((option) => option.optionId === result.optionId)
				) {
					pending.resolve({ outcome: { outcome: "selected", optionId: result.optionId } });
				} else {
					pending.resolve({ outcome: { outcome: "cancelled" } });
				}
				}, () => this.invalidateBinding(binding));
				(binding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(binding.session.sessionId, model.contextWindow);
				this.ompSyncTools(binding, tools);
				await this.awaitContinuation(binding, options.signal);
				return { kind: "handled" };
			}
		}

		if (binding.pendingTools.size > 0) {
			const results = [...binding.pendingTools.values()].map((pending) => ({
				pending,
				message: findToolResult(context, pending.invocation.id, pending.invocation.name),
			}));
			if (results.some((result) => result.message === undefined)) {
				cancelPiTools(binding, "Pi continued without returning every requested tool result");
				return invalidate("needs-reconstruction");
			} else if (!binding.turnCompletion) {
				cancelPiTools(binding, "The previous ACP turn ended before the relayed tool result arrived; the result will be replayed as history in a new continuation");
				binding.pendingTools.clear();
				binding.needsReconstruction = true;
				this.clearServerManagedContext(binding);
			} else {
				const undelivered = hasUndeliveredRelay(binding.delivery, results.map(({ pending }) => pending.invocation.id));
				if (undelivered) {
					binding.ompUnabsorbedToolBoundary = true;
					const boundary = context.messages[binding.pendingContextCount];
					if (boundary?.role === "assistant") {
						binding.ompUnabsorbedToolBoundaryFingerprint = this.ompMessageFingerprint(boundary);
						binding.ompUnabsorbedToolBoundaryNormalized = this.ompMessageFingerprint(this.ompNormalizeAssistantForBoundary(boundary));
					}
				}
				await claimContinuation(binding, async () => {
				const continuationTurn = binding.turnCompletion;
				await this.noteContinuationInstructions(binding, context);
				if (!continuationTurn || binding.turnCompletion !== continuationTurn || binding.abortRequested ||
					options.signal?.aborted || !binding.connection.process.alive) throw abortError();
				binding.writer = writer;
				this.startUsageBoundary(binding);
				if (!undelivered) {
					binding.ompUnabsorbedToolBoundary = false;
					binding.ompUnabsorbedToolBoundaryFingerprint = undefined;
					binding.ompUnabsorbedToolBoundaryNormalized = undefined;
					binding.pendingContextCount = context.messages.length;
					binding.pendingContextFingerprint = this.ompMessagesFingerprint(context.messages);
					binding.pendingConversationFingerprint = this.ompMessagesFingerprint(context.messages.filter(message => message.role !== 'system'));
					this.ompCaptureHistory(binding, context.messages, true);
					binding.ompFallbackContextTokens = estimateContextTokens(context);
				}
				for (const { pending, message } of results) {
					binding.pendingTools.delete(pending.invocation.id);
					pending.resolve(toMcpToolResult(message as ToolResultMessage));
				}
				}, () => this.invalidateBinding(binding));
				(binding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(binding.session.sessionId, model.contextWindow);
				this.ompSyncTools(binding, tools);
				await this.awaitContinuation(binding, options.signal);
				return { kind: "handled" };
			}
		}
		return queue;
	}

	private async runQueued(
		model: AntigravityModel, context: Context, options: OmpStreamOptions, writer: PiEventWriter,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		const key = options.sessionId
			? `sid:${options.sessionId}`
			: (this.findContinuationKey(context) ?? `ephemeral:${crypto.randomUUID()}`);
		const acpModelId = resolveAcpModelId(model, options.reasoning);

		// Once a prompt returns, its checkpoint may still be saving. Requests
		// arriving in that window must queue instead of updating the binding.
		let coldRebuild: ColdRebuildAttribution | undefined;
		const active = this.ompFindLiveBinding(key);
		if (active && ((active.turnCompletion && active.ompTerminalStopReason === undefined) ||
			active.permission || active.pendingTools.size > 0)) {
			await this.modeChanges;
			this.assertEpoch(epoch);
			const outcome = await this.ompHandleActiveMainTurn(active, model, context, options, writer, acpModelId);
			if (outcome.kind === "handled") return;
			if (outcome.invalidatedReason) coldRebuild = { reason: outcome.invalidatedReason, forkFallback: outcome.invalidatedForkFallback };
		}

		const previous = this.queues.get(key);
		const { promise: queue, resolve: release } = Promise.withResolvers<void>();
		this.queues.set(key, queue);
		try {
			await previous;
			await this.modeChanges;
			this.assertEpoch(epoch);
			const liveBinding = this.ompFindLiveBinding(key);
			if (liveBinding?.ompForkInvalidation) {
				await liveBinding.ompForkInvalidation;
				liveBinding.ompForkInvalidation = undefined;
				this.assertEpoch(epoch);
			}
			const target = this.ompSelectAdmissionBaseline(liveBinding, previous ? this.ompCompletedAdmissions.get(key) : undefined);
			const evaluation = target && this.ompEvaluateCommittedPrefix(target, context);
			if (previous && target && evaluation && target.ompCompletedModelId === acpModelId && !target.ompCancelledCheckpoint &&
				target.expectedAssistantFingerprint && context.messages.length === target.messageCount &&
				(evaluation.prefixFingerprint === target.historyFingerprint || evaluation.systemDeltaAccepted || evaluation.rebase.matched)) {
				throw new AntigravityAcpError("invalid_input", "ACP request was already processed by the preceding turn; refusing duplicate dispatch");
			}

			const retained = this.retainedDelivery.get(key);
			if (retained && (context.messages.length < retained.contextCount ||
				this.ompMessagesFingerprint(context.messages.slice(0, retained.contextCount)) !== retained.contextFingerprint)) {
				this.retainedDelivery.delete(key);
			}

			let binding: Binding;
			if (liveBinding) {
				this.assertActive();
				(liveBinding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(liveBinding.session.sessionId, model.contextWindow);
				binding = liveBinding;
			} else {
				const mainRoute: SessionRoute = { kind: "main", routingId: options.sessionId ?? "" };
				binding = await this.getBinding(key, mainRoute, model, acpModelId, writer, this.ompTurnTools(mainRoute, context.tools),
					{ text: currentSystemInstructions(context), fingerprint: instructionFingerprint(context) }, options,
					reason => { coldRebuild ??= { reason }; });
			}
			// Reuse the proof only on the synchronous path that evaluated this
			// exact binding. A restore or snapshot requires a fresh evaluation.
			const resolvedEvaluation = liveBinding && target === liveBinding && evaluation
				? evaluation
				: this.ompEvaluateCommittedPrefix(binding, context);
			await this.runAdmittedMainTurn(binding, resolvedEvaluation, model, context, options, writer, epoch, acpModelId, queue, coldRebuild);
		} finally {
			release();
			if (this.queues.get(key) === queue) {
				this.queues.delete(key);
				this.ompCompletedAdmissions.delete(key);
			}
		}
	}

	private async runAdmittedMainTurn(
		binding: Binding, evaluation: PrefixRebaseEvaluation, model: AntigravityModel, context: Context,
		options: OmpStreamOptions, writer: PiEventWriter, epoch: number, acpModelId: string,
		admissionCompletion: Promise<void>,
		coldRebuild?: ColdRebuildAttribution,
	): Promise<void> {
		const { key, route } = binding;
		const persistent = Boolean(options.sessionId);
		const sessionKind = isCompactionSummaryRoutingId(route.routingId) ? "ephemeral" : "main";
		const tools = this.ompTurnTools(route, context.tools);
		const instructions = currentSystemInstructions(context);
		const setup = { text: instructions, fingerprint: instructionFingerprint(context) };
		const { prefix, prefixFingerprint } = evaluation;

		let ompDispatched = false;
		let ompInFlightPersisted = false;
		let inFlightStarted: number | undefined;
		let forkAttempted = false;
		let forkStart: number | undefined;
		let slotMutatedBeforeDispatch = binding.ompRestoredInstructionDelta;
		let pendingHotReplace: Extract<HotReplaceOutcome, { status: "replaced" }> | undefined;
		let verifiedDeliveryPrefix: string | undefined;
		binding.ompTerminalStopReason = undefined;
		binding.ompAdmissionCompletion = admissionCompletion;
		let onTurnAbort: (() => void) | undefined;
		let deliveryBatch: DeliveryBatch | undefined;
		let deliveryOwner: Binding | undefined;
		let previousPrefix: Partial<Pick<Binding, "historyFingerprint" | "ompConversationFingerprint" | "ompPrunedCheckpoint" |
			"ompImageCheckpoint" | "ompRestoredInstructionDelta" | "ompCompactionAppliedRev" | "ompToolsRefreshPending">> | undefined;
		try {
			// Admission is complete. Only this turn owns binding and relay cleanup.
			if (evaluation.systemDeltaAccepted || evaluation.rebase.matched) {
				previousPrefix = {
					historyFingerprint: binding.historyFingerprint,
					ompConversationFingerprint: binding.ompConversationFingerprint,
					ompPrunedCheckpoint: binding.ompPrunedCheckpoint,
					ompImageCheckpoint: binding.ompImageCheckpoint,
				};
				if (evaluation.systemDeltaAccepted) {
					binding.historyFingerprint = prefixFingerprint;
					this.ompCaptureHistory(binding, prefix, false);
				} else {
					this.ompCommitRebaseHistory(binding, prefix, prefixFingerprint, false);
				}
			}
			let ompRetryResend = binding.messageCount > 0 && context.messages.length === binding.messageCount &&
				prefixFingerprint === binding.historyFingerprint;
			let rebuild = this.classifyMainRebuild(binding, context, tools, ompRetryResend, prefixFingerprint);
			let firstMismatch = evaluation.rebase.firstMismatch;
			const policyEdit = rebuild === "instructions-changed";
			if (rebuild === undefined || policyEdit) this.ompSyncTools(binding, tools);
			// Only consume the completions covered by this plan. More can arrive
			// during resume, model selection or the in-flight checkpoint write.
			const compactionRevAtPlan = binding.ompCompactionCompletedRev;
			const compactionPending = compactionRevAtPlan > binding.ompCompactionAppliedRev;
			const compactionRefresh = !policyEdit && rebuild === undefined && compactionPending && setup.text.length > 0;
			const toolsRefresh = !policyEdit && rebuild === undefined && binding.ompToolsRefreshPending && binding.messageCount > 0;
			const canResumeSession = binding.route.kind === "main" && supportsResumeCapability(binding.initialize);
			const canHotReplacePolicy = binding.ompReplaceableSystemPrompt && canResumeSession;
			const shouldRefreshPolicy = (policyEdit || compactionRefresh) && canHotReplacePolicy;
			// A policy resume already refreshes the bridge. Otherwise tools can
			// resume independently, even when compaction needs a prompt resource.
			const shouldRefreshToolsOnly = toolsRefresh && canResumeSession && !shouldRefreshPolicy;
			if (shouldRefreshPolicy || shouldRefreshToolsOnly) {
				const outcome = await this.ompTryHotReplaceInstructions(
					binding, context, prefix, prefixFingerprint, shouldRefreshPolicy ? setup : undefined, options.signal, epoch,
					() => {
						slotMutatedBeforeDispatch = true;
						// The hot-replace precheck proved this prefix even if its
						// normalized system message no longer hashes to the old value.
						if (binding.pendingContextCount === prefix.length) verifiedDeliveryPrefix = prefixFingerprint;
					},
				);
				this.assertEpoch(epoch);
				if (options.signal?.aborted) throw abortError();
				if (slotMutatedBeforeDispatch && (!isConnectionUsable(binding.connection) || binding.ompInvalidated)) {
					throw new AntigravityAcpError("protocol", "ACP session closed during instruction replacement");
				}
				if (outcome.status === "replaced") {
					pendingHotReplace = outcome;
					binding.session = outcome.session;
					ompRetryResend = binding.messageCount > 0 && context.messages.length === binding.messageCount;
					rebuild = undefined;
				} else if (outcome.status === "skipped") {
					rebuild = outcome.reason;
					firstMismatch = outcome.firstMismatch;
				} else if (outcome.status === "mode-failed") {
					rebuild = policyEdit ? "instructions-changed" : "mode-changed";
				}
				if (!policyEdit) slotMutatedBeforeDispatch = binding.ompRestoredInstructionDelta;
			}
			// A refused refresh leaves the warm bridge usable. Only a successful
			// policy replacement can stand in for the post-compaction resource.
			const reapplyInstructions = compactionRefresh && !rebuild && (!shouldRefreshPolicy || !pendingHotReplace);
			let forkFallback: ForkFallbackReason | undefined;
			if (rebuild) {
				const decision = this.ompEvaluateForkRecovery(binding, context, rebuild, setup);
				if (decision.kind === "eligible") {
					forkAttempted = true;
					const outcome = await this.ompTryAdoptFork(binding, decision.proof, model, tools, setup, options.signal, epoch);
					if (outcome.kind === "adopted") {
						rebuild = undefined;
						previousPrefix = undefined;
						slotMutatedBeforeDispatch = true;
						forkStart = outcome.unseenStart;
					} else {
						forkAttempted = false;
						forkFallback = outcome.reason;
					}
				} else if (decision.kind === "fallback") {
					forkFallback = decision.reason;
					firstMismatch = decision.firstMismatch ?? firstMismatch;
				}
			}
			if (rebuild) {
				if (rebuild === "prefix-mismatch" && !firstMismatch && binding.ompPrunedCheckpoint) {
					const proof = matchPrunedHistoryCheckpoint(binding.ompPrunedCheckpoint, prefix,
						message => this.ompMessageFingerprint(message), { allowSystemDelta: true });
					if (proof.kind === "mismatch") firstMismatch = proof.firstMismatch;
				}
				this.recordMainRebuild(binding, rebuild, context.messages.length, firstMismatch, forkFallback);
				coldRebuild ??= { reason: rebuild, forkFallback };
				if (context.messages.length < binding.messageCount) this.retainedDelivery.delete(key);
				if (verifiedDeliveryPrefix !== undefined) this.retainDelivery(binding, verifiedDeliveryPrefix);
				previousPrefix = undefined;
				verifiedDeliveryPrefix = undefined;
				slotMutatedBeforeDispatch = false;
				ompRetryResend = false;
				await this.dropBinding(key, binding, true);
				binding = await this.getBinding(key, route, model, acpModelId, writer, tools, setup, options);
				binding.ompAdmissionCompletion = admissionCompletion;
			}
			const observer = persistent && !isCompactionSummaryRoutingId(route.routingId)
				? options.ompSessionContinuity : undefined;
			binding.writer = writer;
			if (binding.modelId !== acpModelId) {
				try {
					await binding.connection.setModel(binding.session.sessionId, acpModelId, options.signal);
				} catch (error) {
					if (!slotMutatedBeforeDispatch) await this.invalidateBinding(binding);
					throw error;
				}
				binding.modelId = acpModelId;
				(binding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(binding.session.sessionId, model.contextWindow);
			}
			if (binding.ompCatalogModelId !== undefined && binding.ompCatalogModelId !== model.id) {
				this.clearServerManagedContext(binding);
				binding.ompCatalogModelId = undefined;
			}

			const fresh = binding.messageCount === 0;
			let unseenStart = forkStart ?? binding.messageCount;
			const expected = context.messages[unseenStart];
			if (
				forkStart === undefined && !fresh &&
				expected?.role === "assistant" &&
				this.ompAssistantMatches(binding, expected)
			) {
				unseenStart += 1;
			}
			// Only the seam that actually applied the append channel may omit the
			// instructions resource. An unconfigured connection keeps the legacy
			// resource even when the agent advertises append support.
			const routing = ompRoutingChannel(binding.connection);
			const sessionAppend = routing?.channel === "system-append";
			writer.noteFailureContext({ promptFingerprinted: promptFingerprinted(routing, instructions) });
			const bridgeConfigured = binding.initialize.agentCapabilities?.mcpCapabilities?.http === true &&
				binding.bridge !== undefined && !binding.bridge.empty;
			const sessionGuidance = sessionAppend
				? undefined
				: ompToolGuidance(binding.initialize, routing?.nativeTools ?? "prefer", bridgeConfigured,
					sessionKind, binding.bridge?.projectedToolNames ?? []);
			const deliveryDecision = this.ompDeliveryDecision(binding, context, unseenStart, verifiedDeliveryPrefix !== undefined);
			deliveryBatch = deliveryDecision?.batch;
			deliveryOwner = binding;
			if (options.signal?.aborted) throw abortError();
			const parts = adaptPromptToCapabilities(
				buildPromptParts(context, fresh, unseenStart, {
					contextWindow: model.contextWindow, maxTokens: model.maxTokens, policy: model.ompContextPolicy,
					sessionRouting: sessionAppend, sessionGuidance, reapplyInstructions, promptKind: sessionKind, deliveryBlocks: deliveryBatch?.blocks,
					coldRebuild,
				}, ompRetryResend),
				binding.initialize,
			);
			await this.modeChanges;
			this.assertEpoch(epoch);
			try {
				this.assertDispatchReady(binding);
			} catch (error) {
				if (!slotMutatedBeforeDispatch && !binding.ompDropPromise) await this.invalidateBinding(binding);
				throw error;
			}
			if (options.signal?.aborted) throw abortError();
			const forkTurn = persistent && sessionKind === "main"
				? this.ompBeginForkTurn(binding, context, unseenStart, ompRetryResend, Boolean(parts.seedSteps?.length))
				: undefined;
			binding.ompPendingForkTurn = forkTurn;
			binding.ompInFlight = true;
			inFlightStarted = Date.now();
			await this.persistBinding(binding, inFlightStarted);
			ompInFlightPersisted = true;
			// setPermissionMode sees an idle binding until the turn is published.
			// A later change may be chained while we wait for the current one.
			for (;;) {
				const pending = this.modeChanges;
				await pending;
				if (this.modeChanges === pending) break;
			}
			this.assertEpoch(epoch);
			this.assertDispatchReady(binding);
			if (options.signal?.aborted) throw abortError();

			// Publish the admitted instructions, history and active turn together.
			if (!rebuild && (compactionPending || binding.ompToolsRefreshPending || binding.ompRestoredInstructionDelta)) {
				previousPrefix = {
					...previousPrefix,
					ompRestoredInstructionDelta: binding.ompRestoredInstructionDelta,
					ompCompactionAppliedRev: binding.ompCompactionAppliedRev,
					ompToolsRefreshPending: binding.ompToolsRefreshPending,
				};
				if (compactionPending) binding.ompCompactionAppliedRev = Math.max(binding.ompCompactionAppliedRev, compactionRevAtPlan);
				binding.ompToolsRefreshPending = false;
			}
			binding.ompRestoredInstructionDelta = false;
			if (pendingHotReplace && binding.historyFingerprint !== prefixFingerprint) {
				if (pendingHotReplace.rebased) this.ompCommitRebaseHistory(binding, prefix, prefixFingerprint, false);
				else {
					binding.historyFingerprint = prefixFingerprint;
					this.ompCaptureHistory(binding, prefix, false);
				}
			}
			binding.instructionsFingerprint = setup.fingerprint;
			binding.ompFallbackContextTokens = parts.estimatedContextTokens;
			binding.needsReconstruction = false;
			binding.ompUnabsorbedToolBoundary = false;
			binding.ompUnabsorbedToolBoundaryFingerprint = undefined;
			binding.ompUnabsorbedToolBoundaryNormalized = undefined;
			binding.pendingContextCount = context.messages.length;
			binding.pendingContextFingerprint = this.ompMessagesFingerprint(context.messages);
			binding.pendingConversationFingerprint = this.ompMessagesFingerprint(context.messages.filter(message => message.role !== 'system'));
			this.ompCaptureHistory(binding, context.messages, true);
			binding.relay.beginTurn();
			binding.turnCompletion = admissionCompletion;
			if (options.signal) {
				const turnSignal = options.signal;
				const promptBinding = binding;
				onTurnAbort = () => {
					if (steerMode() === 'queue' && isSteerAbort(turnSignal) && !promptBinding.ompSeeding) {
						promptBinding.connection.muteSteerChunks?.(promptBinding.session.sessionId);
					} else {
						if (forkTurn) forkTurn.explicitAbort = true;
						abortTurn(promptBinding);
					}
				};
				turnSignal.addEventListener("abort", onTurnAbort, { once: true });
				if (turnSignal.aborted) onTurnAbort();
			}
			ompDispatched = true;
			previousPrefix = undefined;
			binding.serverManagedObserver = observer;
			binding.lastCommittedContextTokensSource = undefined;
			binding.ompCatalogModelId = model.id;

			const ompSeedUsage = parts.seedSteps?.length
				? await this.runSeedSteps(binding, parts.seedSteps, "main", writer.failureContext, options.signal)
				: undefined;
			const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
			const request = { sessionId: binding.session.sessionId, prompt: parts.prompt };
			this.startUsageBoundary(binding);
			const response = routed.promptWithMinUsageRev
				? await routed.promptWithMinUsageRev(request, options.signal, () => binding.boundaryUsageRev, forkTurn)
				: await binding.connection.prompt(request, options.signal);
			if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
			const activeWriter = binding.writer ?? writer;
			if (binding.ompInvalidated) throw new AntigravityAcpError('protocol', 'ACP session ownership was lost');
			binding.ompTerminalStopReason = response.stopReason;
			if (binding.abortRequested || response.stopReason === "cancelled") throw abortError();
			const promptUsage = usageFromPrompt(response, binding.ompFallbackContextTokens);
			const usage = ompSeedUsage ? mergeUsage(promptUsage, ompSeedUsage) : promptUsage;
			activeWriter.message.usage = usage;
			this.metrics.record(response, usage);
			const noticeCapture = binding.connection.consumeNoticeCapture?.(binding.session.sessionId);
			const turnText = activeWriter.message.content.map(block => block.type === "text" ? block.text : "").join("");
			const substantive = hasSubstantiveOutput(activeWriter.message.content);
			const failureCapture = !substantive || noticeCapture?.terminal !== undefined ? noticeCapture : undefined;
			const quota = quotaFromEvidence(turnText, failureCapture);
			if (quota) await this.ompThrowQuota(binding, quota);
			const rejected = response.stopReason === "refusal" || promptUsage.totalTokens === 0;
			const overflow = rejected ? contextOverflow(turnText) : undefined;
			if (overflow) throw new AcpFailure("context", overflow, { requiresCompaction: true });
			// agy reports its own failures as dropped notice lines; a terminal
			// banner always fails the turn, and any captured detail fails a turn
			// that produced no substantive output (while allowing a transient
			// attempt-1 retry that recovered with a real answer).
			if (failureCapture) {
				throw captureFailure(failureCapture, activeWriter.failureContext, undefined, substantive);
			}
			// The batch is only delivered once this prompt turn actually consumed
			// it; a throw, a quota/banner failure or a cancellation leaves the
			// obligations open for the next turn.
			if (deliveryBatch && deliveryOwner && response.stopReason !== "refusal") deliveryOwner.delivery.commit(deliveryBatch);
			activeWriter.message.rawStopReason = response.stopReason;
			const completedModelId = binding.modelId;
			binding.ompCompletedModelId = completedModelId;
			binding.messageCount = binding.pendingContextCount || parts.messageCount;
			binding.historyFingerprint = binding.pendingContextFingerprint;
			binding.ompConversationFingerprint = binding.pendingConversationFingerprint;
			binding.ompPrunedCheckpoint = binding.ompPendingPrunedCheckpoint;
			binding.ompImageCheckpoint = binding.ompPendingImageCheckpoint;
            if (binding.ompUnabsorbedToolBoundary && binding.ompUnabsorbedToolBoundaryFingerprint) {
              binding.expectedAssistantFingerprint = binding.ompUnabsorbedToolBoundaryFingerprint;
              binding.ompExpectedAssistantNormalized = binding.ompUnabsorbedToolBoundaryNormalized;
              binding.ompExpectedAssistantHasOutput = true;
            } else if (!binding.ompUnabsorbedToolBoundary) {
              binding.expectedAssistantFingerprint = this.ompMessageFingerprint(activeWriter.message.content.length
                ? activeWriter.message : { ...activeWriter.message, content: [{ type: 'text', text: '' }] });
              binding.ompExpectedAssistantNormalized = this.ompMessageFingerprint(this.ompNormalizeAssistantForBoundary(activeWriter.message));
              binding.ompExpectedAssistantHasOutput = activeWriter.message.content.some(block => block.type !== 'text' || block.text.length > 0);
            }
            binding.ompInFlight = false;
			binding.ompCancelledCheckpoint = false;
			binding.ompCancelledHadOutput = false;
			const wasForkUnconfirmed = binding.ompForkUnconfirmed;
			const { persisted, retained } = await this.persistCompletedTurn(binding, model.id, response.stopReason, usage);
			if (persisted && persistent && epoch === this.bindingEpoch && !binding.ompInvalidated && !binding.needsReconstruction &&
				response.stopReason !== "refusal" &&
				binding.messageCount > 0 && binding.expectedAssistantFingerprint) {
				this.ompCompletedAdmissions.set(key, {
					acpSessionId: binding.session.sessionId,
					ompCheckpointVersion: checkpointVersion(binding),
					ompCompletedModelId: completedModelId,
					messageCount: binding.messageCount,
					historyFingerprint: binding.historyFingerprint,
					ompConversationFingerprint: binding.ompConversationFingerprint,
					instructionsFingerprint: binding.instructionsFingerprint,
					expectedAssistantFingerprint: binding.expectedAssistantFingerprint,
					ompPrunedCheckpoint: binding.ompPrunedCheckpoint,
					ompImageCheckpoint: binding.ompImageCheckpoint,
					ompCancelledCheckpoint: false,
					needsReconstruction: false,
					ompInvalidated: false,
				});
			}
			if (persisted && retained && !binding.ompInvalidated && !binding.needsReconstruction &&
				(response.stopReason === "end_turn" || (!fresh && !wasForkUnconfirmed &&
					(response.stopReason === "max_tokens" || response.stopReason === "max_turn_requests")))) {
				await binding.connection.confirmReplacement?.(key, binding.session.sessionId);
			}
			// Ephemeral sessions have no resume path. Retire them before the
			// terminal event so callers observe cleanup as soon as the stream ends.
			if (!persistent) await this.dropBinding(key, binding);
			switch (response.stopReason) {
				case "refusal":
					throw new AcpFailure("refusal", "Antigravity refused the request");
				case "max_tokens":
				case "max_turn_requests":
					activeWriter.done("length");
					break;
				default:
					activeWriter.done("stop");
			}
		} catch (error) {
			// A failed pre-dispatch attempt did not supersede the last clean checkpoint.
			// Keep the live binding from hiding the accepted prefix from queued waiters.
			if (previousPrefix) Object.assign(binding, previousPrefix);
			const replayWriter = binding.writer ?? writer;
			const authReplay = ompDispatched && !binding.ompInvalidated && !binding.abortRequested && !isAbort(error) &&
				replayWriter === writer && replayWriter.message.content.length === 0 &&
				!this.authReplayedWriters.has(writer) && isProcessReplayFailure(error);
			if (!authReplay) binding.writer?.fail(error, isAbort(error));
			if (!ompDispatched) {
				if (!ompInFlightPersisted) binding.ompInFlight = false;
				if (forkStart !== undefined && inFlightStarted !== undefined && !binding.ompInvalidated) {
					// Even a rejected save may have installed the marker before lock release.
					// Reconcile under the store lock while we still hold the session lease.
					binding.ompInFlight = false;
					try {
						await this.sessionStore!.restoreUndispatchedFork(binding.piSessionId!, binding.session.sessionId,
							inFlightStarted, binding.ompCompletedModelId!, binding.ompForkEvidence);
					} catch {
						// An unrecoverable in-flight marker will force a safe cold start.
						if (!binding.ompForkEvidence) await this.ompClearStoredEvidence(binding, binding.session.sessionId);
					}
				}
				if (forkAttempted || (slotMutatedBeforeDispatch && !ompInFlightPersisted && !binding.ompInvalidated)) {
					// Preserve pending tool delivery independently of the store's
					// catch-path decision about the previous checkpoint.
					this.retainDelivery(binding, verifiedDeliveryPrefix);
					await this.dropBinding(key, binding);
				} else if (isAbort(error) || binding.abortRequested || ompInFlightPersisted || binding.ompInvalidated) {
					this.retainDelivery(binding, verifiedDeliveryPrefix);
					if (!binding.ompDropPromise) await this.invalidateBinding(binding);
				}
			} else if (isAbort(error) || binding.abortRequested) {
				abortTurn(binding);
				if (binding.connection.process.alive && !binding.ompInvalidated && !binding.needsReconstruction && !binding.ompSeeding &&
					binding.ompTerminalStopReason !== undefined && ['cancelled', 'end_turn', 'max_turn_requests', 'max_tokens'].includes(binding.ompTerminalStopReason)) {
					const base = this.ompSafeCancelledBase(binding);
					binding.ompForkEvidence = base;
					binding.ompForkBaseRebase = base ? binding.ompPendingForkTurn?.rebase : undefined;
					binding.ompCompletedModelId = binding.modelId;
					binding.messageCount = binding.pendingContextCount;
					binding.historyFingerprint = binding.pendingContextFingerprint;
					binding.ompConversationFingerprint = binding.pendingConversationFingerprint;
					binding.ompPrunedCheckpoint = binding.ompPendingPrunedCheckpoint;
					binding.ompImageCheckpoint = binding.ompPendingImageCheckpoint;
					binding.expectedAssistantFingerprint = this.ompMessageFingerprint((binding.writer ?? writer).message);
					binding.ompExpectedAssistantNormalized = this.ompMessageFingerprint(this.ompNormalizeAssistantForBoundary((binding.writer ?? writer).message));
					binding.ompCancelledCheckpoint = true;
					this.clearServerManagedContext(binding);
					binding.ompCancelledHadOutput = (binding.writer ?? writer).message.content.length > 0;
					binding.ompExpectedAssistantHasOutput = binding.ompCancelledHadOutput;
					binding.ompInFlight = false;
					try { await this.persistBinding(binding); } catch (checkpointError) { this.retainDelivery(binding); await this.invalidateBinding(binding); throw checkpointError; }
				} else { this.retainDelivery(binding); await this.invalidateBinding(binding); }
			} else if (authReplay) {
				// Drop the binding (and its saved session) so the retry rebuilds on a
				// fresh process and reseeds history; the half-persisted ACP turn
				// must not be resumed. Detach the writer first: late chunks from
				// the expired attempt must not reach the writer the replay reuses.
				binding.writer = undefined;
				this.retainDelivery(binding);
				await this.invalidateBinding(binding);
				this.authReplayedWriters.add(writer);
				throw new AcpAuthReplay();
			} else if (ompDispatched && !binding.ompInvalidated) {
				// The prompt may have reached the server before a quota refusal.
				// Never keep the pre-dispatch checkpoint as a resumable boundary:
				// doing so can replay context the server already absorbed.
				this.retainDelivery(binding); await this.invalidateBinding(binding);
			}
			throw error;
		} finally {
			if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
			if (ompDispatched) binding.relay.endTurn();
			binding.ompPendingForkTurn = undefined;
			if (binding.ompForkInvalidation) await binding.ompForkInvalidation;
			if (deliveryBatch && deliveryOwner) deliveryOwner.delivery.abandon(deliveryBatch);
			binding.turnCompletion = undefined;
			binding.ompFallbackContextTokens = undefined;
			binding.abortRequested = false;
			binding.writer = undefined;
			binding.ompSeeding = false;
			binding.ompSeedGuard = undefined;
			binding.ompPendingPrunedCheckpoint = undefined;
			binding.ompPendingImageCheckpoint = undefined;
			if (!persistent || !isConnectionUsable(binding.connection)) {
				if (!binding.ompDropPromise) {
					if (!isConnectionUsable(binding.connection)) this.retainDelivery(binding);
					await this.dropBinding(key, binding);
				}
			}
			binding.ompAdmissionCompletion = undefined;
		}
	}

	// A parent-owned BTW shadow. One connection and ACP session per owning main
	// routing id, seeded once and then reused with prefix deltas.
	private async runShadow(
		route: Extract<SessionRoute, { kind: "shadow" }>,
		model: AntigravityModel,
		context: Context,
		options: OmpStreamOptions,
		writer: PiEventWriter,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		await this.modeChanges;
		this.assertEpoch(epoch);
		const key = shadowBindingKey(route.parentRoutingId);
		const tools = context.tools ?? [];
		const instructions = currentSystemInstructions(context);
		const acpModelId = resolveAcpModelId(model, options.reasoning);
		const instructionsFingerprint = instructionFingerprint(context);

		const sideMessages: readonly SideMessage[] = context.messages;
		const layout = sideLayout(sideMessages);
		const setup = { text: instructions, fingerprint: instructionsFingerprint };
		let binding = await this.getBinding(key, route, model, acpModelId, writer, tools, setup, options);
		if (binding.turnCompletion) {
			throw new AntigravityAcpError("invalid_input", "ACP side request is already in progress for this conversation");
		}
		const current = { modelId: acpModelId, mode: this.permissionMode, instructions: instructionsFingerprint };
		// OMP evicts the oldest images from the shared history before side turns
		// too (composer prediction, titles). Like the main route, a proven
		// eviction only moves the checkpoint; the ACP session already holds the
		// pre-eviction history.
		const shadow = binding.shadow;
		if (shadow?.kind === "clean" && layout.mainLength >= shadow.absorbed) {
			const saved = shadow.fingerprints.slice(0, shadow.absorbed);
			const evicted = layout.fingerprints.slice(0, shadow.absorbed);
			const imageCount = this.ompContextImageCount(context.messages);
			if (!sameFingerprints(saved, evicted) && Number.isSafeInteger(imageCount) &&
				matchesImageHistoryCheckpoint(binding.ompImageCheckpoint,
					context.messages.slice(0, shadow.absorbed) as unknown as readonly SideMessage[], shadowMessageFingerprint,
					{ requireMarker: imageCount > OMP_PROVIDER_IMAGE_BUDGET, acceptUnchanged: true })) {
				binding.shadow = { ...shadow, fingerprints: [...evicted, ...shadow.fingerprints.slice(shadow.absorbed)] };
			}
		}
		const plan: ShadowPlan = binding.instructionsFingerprint !== undefined && binding.instructionsFingerprint !== instructionsFingerprint
			? { kind: "rebuild", reason: "instructions" }
			: binding.cwd === process.cwd()
				? planShadowDispatch(binding.shadow, layout, current, sideMessages)
				: { kind: "rebuild", reason: "rewind" };
		if (plan.kind === "rebuild") {
			this.recordRebuild({
				routeKind: "shadow", reason: plan.reason,
				previousCount: binding.shadow?.kind === "clean" ? binding.shadow.absorbed : 0,
				incomingCount: layout.mainLength,
			});
			await this.dropBinding(key, binding, true);
			binding = await this.getBinding(key, route, model, acpModelId, writer, tools, setup, options);
		}
		await this.modeChanges;
		this.assertEpoch(epoch);
		if (!binding.connection.process.alive) {
			await this.invalidateBinding(binding);
			throw new AntigravityAcpError("protocol", "ACP session closed before prompt dispatch");
		}
		if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== this.permissionMode) {
			await this.invalidateBinding(binding);
			throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
		}
		// Two side turns cannot interleave on one shadow session. OMP runs BTW
		// turns one at a time; a duplicate dispatch fails loudly instead of
		// corrupting the shared checkpoint.
		if (binding.turnCompletion) {
			throw new AntigravityAcpError("invalid_input", "ACP side request is already in progress for this conversation");
		}
		const mainCheckpoint = capturePrunedHistoryCheckpoint(sideMessages.slice(0, layout.mainLength),
			(_message, index) => layout.fingerprints[index]!);

		// A shadow seed carries the whole supplied side context. Later turns drop
		// the ephemeral scaffold the ACP session already holds and send only what
		// is unseen: main-history growth plus the new question.
		const fresh = plan.kind === "seed" || plan.kind === "rebuild";
		const dispatchContext: Context = fresh ? context : {
			...context,
			messages: [...context.messages.slice(0, layout.mainLength), context.messages[context.messages.length - 1]!],
		};
		const unseenStart = fresh ? 0 : plan.kind === "delta" ? plan.unseenStart : dispatchContext.messages.length;
		const routing = ompRoutingChannel(binding.connection);
		const sessionAppend = routing?.channel === "system-append";
		writer.noteFailureContext({ promptFingerprinted: promptFingerprinted(routing, instructions) });
		const bridgeConfigured = binding.initialize.agentCapabilities?.mcpCapabilities?.http === true &&
			binding.bridge !== undefined && !binding.bridge.empty;
		// A side turn never executes tools. Its legacy prompt guidance must say
		// so instead of advertising the main omp_task delegation mapping, and the
		// prompt planner must use the ephemeral history/continuation/retry text
		// that prohibits every tool call rather than only the omp_ guidance.
		const sessionGuidance = sessionAppend
			? undefined
			: ompToolGuidance(binding.initialize, routing?.nativeTools ?? "prefer", bridgeConfigured,
				"ephemeral", binding.bridge?.projectedToolNames ?? []);
		// OMP's occupancy signal describes the whole side context, not the delta
		// bytes this turn happened to send. Compute it once and pass it through
		// instead of estimating both the dispatch slice and the full context.
		const estimatedContextTokens = estimateContextTokens(context);
		const shadowCompactionRev = binding.ompCompactionCompletedRev;
		const shadowReapply = shadowCompactionRev > binding.ompCompactionAppliedRev && instructions.length > 0;
		if (options.signal?.aborted) throw abortError();
		const planned = adaptPromptToCapabilities(
			buildPromptParts(dispatchContext, fresh, unseenStart, {
				contextWindow: model.contextWindow, maxTokens: model.maxTokens, policy: model.ompContextPolicy,
				sessionRouting: sessionAppend, sessionGuidance, reapplyInstructions: shadowReapply, promptKind: "ephemeral", estimatedContextTokens,
			}, plan.kind === "retry"),
			binding.initialize,
		);
		const parts = { ...planned, estimatedContextTokens };

		let completeTurn: (() => void) | undefined;
		binding.writer = writer;
		binding.relay.beginTurn();
		binding.turnCompletion = new Promise<void>((resolve) => { completeTurn = resolve; });
		binding.ompInFlight = true;
		binding.ompTerminalStopReason = undefined;
		binding.instructionsFingerprint = instructionsFingerprint;
		binding.ompFallbackContextTokens = parts.estimatedContextTokens;
		const previousCompactionRev = binding.ompCompactionAppliedRev;
		try {
			if (options.signal?.aborted) throw abortError();
			const seedUsage = parts.seedSteps?.length
				? await this.runSeedSteps(binding, parts.seedSteps, "shadow", writer.failureContext, options.signal)
				: undefined;
			binding.ompCompactionAppliedRev = Math.max(binding.ompCompactionAppliedRev, shadowCompactionRev);
			const response = await binding.connection.prompt(
				{ sessionId: binding.session.sessionId, prompt: parts.prompt },
				options.signal,
			);
			const activeWriter = binding.writer ?? writer;
			if (binding.ompInvalidated) throw new AntigravityAcpError("protocol", "ACP session ownership was lost");
			binding.ompTerminalStopReason = response.stopReason;
			const promptUsage = usageFromPrompt(response, binding.ompFallbackContextTokens);
			const usage = seedUsage ? mergeUsage(promptUsage, seedUsage) : promptUsage;
			activeWriter.message.usage = usage;
			this.metrics.record(response, usage);
			const shadowNoticeCapture = binding.connection.consumeNoticeCapture?.(binding.session.sessionId);
			const turnText = activeWriter.message.content.map(block => block.type === "text" ? block.text : "").join("");
			const substantive = hasSubstantiveOutput(activeWriter.message.content);
			const failureCapture = !substantive || shadowNoticeCapture?.terminal !== undefined ? shadowNoticeCapture : undefined;
			const quota = response.stopReason === "cancelled" ? undefined : quotaFromEvidence(turnText, failureCapture);
			if (quota) await this.ompThrowQuota(binding, quota);
			const rejected = response.stopReason === "refusal" || promptUsage.totalTokens === 0;
			const overflow = response.stopReason !== "cancelled" && rejected ? contextOverflow(turnText) : undefined;
			if (overflow) throw new AcpFailure("context", overflow, { requiresCompaction: true });
			if (failureCapture && response.stopReason !== "cancelled") {
				throw captureFailure(failureCapture, activeWriter.failureContext, undefined, substantive);
			}
			activeWriter.message.rawStopReason = response.stopReason;
			if (response.stopReason === "cancelled") throw abortError();
			// The ACP session now holds exactly this side context; the next turn
			// may reuse it while the leading main history is unchanged.
			binding.shadow = {
				kind: "clean",
				fingerprints: layout.fingerprints,
				absorbed: layout.mainLength,
				mainCheckpoint,
				...current,
			};
			binding.ompImageCheckpoint = captureImageHistoryCheckpoint(
				context.messages.slice(0, layout.mainLength) as unknown as readonly SideMessage[], shadowMessageFingerprint);
			binding.ompInFlight = false;
			switch (response.stopReason) {
				case "refusal":
					throw new AcpFailure("refusal", "Antigravity refused the request");
				case "max_tokens":
				case "max_turn_requests":
					activeWriter.done("length");
					break;
				default:
					activeWriter.done("stop");
			}
		} catch (error) {
			if (binding.ompTerminalStopReason === undefined) binding.ompCompactionAppliedRev = previousCompactionRev;
			binding.ompInFlight = false;
			const replayWriter = binding.writer ?? writer;
			const authReplay = !binding.ompInvalidated && !binding.abortRequested && !isAbort(error) &&
				replayWriter === writer && replayWriter.message.content.length === 0 &&
				!this.authReplayedWriters.has(writer) && isProcessReplayFailure(error);
			if (!authReplay) binding.writer?.fail(error, isAbort(error));
			if (authReplay) {
				// A side turn has no checkpoint worth keeping: drop the expired
				// binding and let the replay reseed on a fresh process. Detach the
				// writer first so late chunks cannot reach the reused writer.
				binding.writer = undefined;
				await this.invalidateBinding(binding).catch(() => undefined);
				this.authReplayedWriters.add(writer);
				throw new AcpAuthReplay();
			}
			binding.shadow = {
				kind: "uncertain",
				reason: isAbort(error) || binding.abortRequested ? "cancelled" : "failed",
			};
			await this.invalidateBinding(binding).catch(() => undefined);
			throw error;
		} finally {
			completeTurn?.();
			binding.relay.endTurn();
			binding.turnCompletion = undefined;
			binding.ompFallbackContextTokens = undefined;
			binding.abortRequested = false;
			binding.writer = undefined;
			binding.ompSeeding = false;
			binding.ompSeedGuard = undefined;
			cancelPiTools(binding, "Side turns do not execute tools");
		}
	}

	private async runSeedSteps(
		binding: Binding, steps: ContentBlock[][], routeKind: HistorySeedRouteKind,
		failureContext: AcpFailureContext | undefined, signal?: AbortSignal,
	): Promise<SeedUsage> {
		const timeouts = resolveSeedTimeouts();
		const savedWriter = binding.writer;
		binding.writer = undefined;
		binding.ompSeeding = true;
		try {
			let usage: SeedUsage;
			for (const [index, step] of steps.entries()) {
				if (signal?.aborted || binding.abortRequested) throw abortError();
				const meta = { routeKind, stepIndex: index + 1, stepCount: steps.length, stepBytes: seedStepBytes(step) };
				const next = await this.promptSeedStep(binding, step, meta, timeouts, failureContext, signal);
				if (next) usage = usage ? mergeUsage(usage, next) : next;
			}
			// On failure the outer turn handler must retire the partial session,
			// even when a normal (fully seeded) quota failure would keep it.
			binding.ompSeeding = false;
			return usage;
		} finally {
			binding.writer = savedWriter;
		}
	}

	private async promptSeedStep(
		binding: Binding, prompt: ContentBlock[], meta: SeedStepMeta, timeouts: HistorySeedTimeouts,
		failureContext: AcpFailureContext | undefined, signal?: AbortSignal,
	): Promise<SeedUsage> {
		const guard = new HistorySeedGuard(signal, { ...timeouts, ...meta });
		const { sessionId } = binding.session;
		let outcome: "ok" | "failed" | "aborted" = "failed";
		let failureCode: HistorySeedFailureCode | undefined;
		const checkEvidence = async (completed: boolean) => {
			const capture = binding.connection.consumeNoticeCapture?.(sessionId);
			const text = guard.text;
			// A filtered retry must not hide a genuine quota notice's reset time.
			const quota = quotaFromEvidence(text, capture);
			if (quota) await this.ompThrowQuota(binding, quota);
			if (capture && (capture.terminal !== undefined || capture.refusedDetail !== undefined || (completed && text.trim() !== "OK"))) {
				throw captureFailure(capture, failureContext, meta);
			}
			const banner = extractStandaloneWarningBanner(text);
			if (banner) {
				throw captureFailure({ terminal: banner, apiDetail: banner }, failureContext, meta);
			}
		};
		binding.ompSeedGuard = guard;
		try {
			let response: PromptResponse;
			try {
				response = await guard.run(seedSignal => binding.connection.prompt({ sessionId, prompt }, seedSignal));
			} catch (error) {
				if (signal?.aborted || binding.abortRequested) throw abortError();
				await checkEvidence(false);
				throw error;
			}
			if (binding.ompInvalidated) throw new AntigravityAcpError("protocol", "ACP session ownership was lost");
			if (signal?.aborted || binding.abortRequested || response.stopReason === "cancelled") throw abortError();
			await checkEvidence(true);
			if (response.stopReason !== "end_turn") throw new AntigravityAcpError("protocol", `ACP seed step stopped early with ${response.stopReason}`);
			guard.assertAcknowledged();
			outcome = "ok";
			return usageFromPrompt(response);
		} catch (error) {
			if (error instanceof HistorySeedError) {
				failureCode = error.code;
				throw new AntigravityAcpError("protocol", error.message, { cause: error });
			}
			if (isAbort(error)) outcome = "aborted";
			throw error;
		} finally {
			guard.dispose();
			binding.ompSeedGuard = undefined;
			if (process.env.OMP_ACP_TRACE === "1") {
				console.error("[ACP seed]", JSON.stringify({ outcome, ...guard.snapshot(), failureCode }));
			}
		}
	}

	private async ompThrowQuota(binding: Binding, quota: { resetAt?: string }): Promise<never> {
		if (binding.permission || binding.pendingTools.size > 0) await this.invalidateBinding(binding);
		throw new AntigravityAcpError("quota", `Antigravity quota exceeded for ${binding.modelId}.${quota.resetAt ? ` Resets at ${quota.resetAt}.` : ""}`);
	}

	private async awaitContinuation(binding: Binding, signal?: AbortSignal): Promise<void> {
		const completion = binding.turnCompletion;
		if (!completion) return;
		if (!signal) {
			await completion;
			return;
		}
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			if (binding.turnCompletion !== completion || binding.abortRequested) return;
			abortTurn(binding);
			void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			killTimer = setTimeout(() => {
				if (binding.turnCompletion === completion) void binding.connection.close();
			}, 1_500);
		};
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		try {
			await completion;
		} finally {
			signal.removeEventListener("abort", abort);
			if (killTimer) clearTimeout(killTimer);
		}
	}

	private findContinuationKey(context: Context): string | undefined {
		for (const binding of this.resolvedBindings) {
			// A side channel never parks a tool result or a permission answer.
			if (binding.route.kind === "shadow") continue;
			if (binding.permission && findPermissionResult(context, binding.permission.id)) return binding.key;
			if (
				binding.pendingTools.size > 0 &&
				[...binding.pendingTools.values()].every((pending) =>
					findToolResult(context, pending.invocation.id, pending.invocation.name),
				)
			) {
				return binding.key;
			}
		}
		return undefined;
	}

	private async getBinding(
		key: string,
		route: SessionRoute,
		model: AntigravityModel,
		acpModelId: string,
		writer: PiEventWriter,
		tools: Context["tools"],
		instructions: BindingInstructions,
		options: OmpStreamOptions,
		onColdStart?: (reason: ColdStartReason) => void,
	): Promise<Binding> {
		this.assertActive();
		const existing = this.bindings.get(key);
		if (existing) {
            const value = await existing;
            (value.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(value.session.sessionId, model.contextWindow);
            if (!value.ompInvalidated) return value;
            await value.ompDropPromise;
            if (this.bindings.get(key) === existing) this.bindings.delete(key);
            return this.getBinding(key, route, model, acpModelId, writer, tools, instructions, options, onColdStart);
          }
		const created = this.createBinding(key, route, model, acpModelId, writer, tools ?? [], instructions, options, onColdStart).catch((error) => {
			if (this.bindings.get(key) === created) this.bindings.delete(key);
			throw error;
		});
		this.bindings.set(key, created);
		return created;
	}

	private async createBinding(
		key: string,
		route: SessionRoute,
		model: AntigravityModel,
		acpModelId: string,
		writer: PiEventWriter,
		tools: NonNullable<Context["tools"]>,
		instructions: BindingInstructions,
		{ apiKey, signal, ompSessionContinuity }: OmpStreamOptions,
		onColdStart?: (reason: ColdStartReason) => void,
	): Promise<Binding> {
		const cwd = process.cwd();
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		let relayBridge: PiMcpBridge | undefined;
		const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
		let session: AcpNewSessionResponse | undefined;
		let restored = false;
		const epoch = this.bindingEpoch;
		let leaseLost = false;
		let releaseLease: (() => Promise<void>) | undefined;
		const connection = this.createConnection({
			cwd,
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
			handlers: {
				onUpdate: (notification) => this.consumeUpdate(binding, notification),
				onActivity: id => { if (binding && binding.session.sessionId === id) binding.ompSeedGuard?.noteActivity(); },
				onHiddenToolAttempt: id => { if (binding && binding.session.sessionId === id) binding.ompSeedGuard?.rejectTool(); },
				onPermission: (request) => this.requestPermission(binding, request),
            },
          });
          try {
            if (key.startsWith('sid:') && typeof this.sessionStore?.acquireSessionLease === 'function') {
              const releaseOwnedLease = await this.sessionStore.acquireSessionLease(key.slice(4), () => {
                leaseLost = true;
                if (binding) {
                  binding.ompInvalidated = true;
                  this.clearServerManagedContext(binding);
                }
                void connection.close().catch(() => {});
              });
              let releaseDone: Promise<void> | undefined;
              const releaseOwned = async () => {
                if (releaseDone) return releaseDone;
                releaseDone = releaseOwnedLease().catch(() => {});
                return releaseDone;
              };
              releaseLease = async (wait = false) => {
                if (connection.process.alive) {
                  if (wait) {
                    await Promise.race([
                      connection.process.exited,
                      new Promise(resolve => setTimeout(resolve, 2000)),
                    ]).catch(() => {});
                  } else {
                    void connection.process.exited.then(releaseOwned).catch(() => {});
                    return;
                  }
                }
                await releaseOwned();
              };
              this.assertEpoch(epoch);
            }
			const initialize = await connection.initialize(signal);
			this.assertEpoch(epoch);
			// initialize has completed and the MCP capability is known, so the
			// session RPCs below can carry the complete instruction through the
			// advertised system-append channel instead of the first prompt. A side
			// binding routes the ephemeral tool guidance, never the main one.
			const routed = connection as AntigravityAcpConnection & OmpRoutedConnection;
			routed.setOmpSystemInstructions?.(instructions.text);
			routed.setOmpSessionKind?.(route.kind === "shadow" || isCompactionSummaryRoutingId(route.routingId) ? "ephemeral" : "main");
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const omittedTools = initialize.agentCapabilities?.mcpCapabilities?.http === true
				? planToolProjection(tools)
				: tools.filter((tool) => tool.name !== PERMISSION_TOOL_NAME).map((tool) => ({ name: tool.name, reason: "Agent did not advertise MCP over HTTP" }));
			const relayConfig = this.ompRelayConfig();
			const relay = new ToolRelay(relayConfig);
			const delivery = new RelayDelivery(relay);
			const relayCollision = relayConfig.enabled ? tools.find(tool => projectedMcpName(tool.name) === TOOL_RELAY_CONTROL_NAME) : undefined;
			if (relayCollision) throw new AntigravityAcpError("invalid_input", "Tool " + relayCollision.name + " collides with the relay control tool " + TOOL_RELAY_CONTROL_NAME + "; rename it or disable OMP_ACP_TOOL_RELAY_MS");
			let mcpServer;
			let relayServer;
			if (tools.length > 0 && initialize.agentCapabilities?.mcpCapabilities?.http === true) {
				bridge = new PiMcpBridge({
					tools,
					onCall: async (invocation) => {
						const result = await relay.call(invocation, () => this.requestPiTool(binding, invocation));
						delivery.observe(invocation, relayNoticeCallId(result));
						return result;
					},
				});
				mcpServer = await bridge.start();
				if (relayConfig.enabled) {
					relayBridge = new PiMcpBridge({
						tools: [relayControlTool],
						onCall: async (invocation) => {
							const callId = invocation.arguments.call_id;
							if (typeof callId !== "string" || !callId) {
								return { content: [{ type: "text", text: "call_id must be a non-empty string" }], isError: true };
							}
							const result = await relay.await(callId);
							delivery.consume(callId, result);
							return result;
						},
					});
					relayServer = await relayBridge.start();
					if (relayServer) relayServer.name = "pi-relay";
				}
			}
			routed.setOmpProjectedToolNames?.(bridge?.projectedToolNames ?? []);
			const mcpServers: McpServer[] = [];
			if (mcpServer) mcpServers.push(mcpServer);
			if (relayServer) mcpServers.push(relayServer);
			const supportsHotReplace = route.kind === "main" && Boolean(piSessionId) && !isCompactionSummaryRoutingId(route.routingId) &&
				supportsReplaceableSystemPrompt(initialize) &&
				typeof routed.setOmpDeferSystemPromptToResume === "function";
			let replaceableSystemPrompt = false;
			let saved = piSessionId ? await this.sessionStore?.get(piSessionId) : undefined;
			const coldReason: ColdStartReason = !saved ? "no-saved-session"
				: saved.ompInFlight === true ? "in-flight-checkpoint"
				: saved.ompCheckpointVersion !== (supportsHotReplace ? 2 : 1) ? "checkpoint-version-mismatch"
				: saved.cwd !== cwd ? "cwd-changed" : "restore-failed";
			if (saved && (saved.ompCheckpointVersion !== (supportsHotReplace ? 2 : 1) || saved.ompInFlight !== false)) {
				await connection.retireForReplacement?.(key, saved.acpSessionId);
				await this.ompRemoveSaved(saved.piSessionId, saved.acpSessionId);
				saved = undefined;
			}
			if (saved?.cwd === cwd) {
				if (supportsResumeCapability(initialize)) {
					try {
						const resumed = await connection.resumeSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...resumed };
						restored = true;
						replaceableSystemPrompt = supportsHotReplace && routed.toolRouting?.channel === "system-append";
					} catch (error) {
						this.assertEpoch(epoch);
						if (signal?.aborted || isAbort(error) || !isConnectionUsable(connection)) throw error;
						// Some builds advertise resume before implementing it.
					}
				}
				if (!session && initialize.agentCapabilities?.loadSession === true) {
					try {
						const loaded = await connection.loadSession(saved.acpSessionId, cwd, mcpServers, signal);
						session = { sessionId: saved.acpSessionId, ...loaded };
						restored = true;
					} catch (error) {
						this.assertEpoch(epoch);
						if (signal?.aborted || isAbort(error) || !isConnectionUsable(connection)) throw error;
						// Both restore paths rejected the ID. Retire it below.
					}
				}
			}
			if (!session && saved) { await connection.retireForReplacement?.(key, saved.acpSessionId); await this.ompRemoveSaved(saved.piSessionId, saved.acpSessionId); }
			if (!session) {
				onColdStart?.(coldReason);
				if (supportsHotReplace) {
					routed.setOmpDeferSystemPromptToResume?.(true);
					let created: AcpNewSessionResponse;
					try {
						created = await connection.newSession(cwd, signal, mcpServers);
					} finally {
						routed.setOmpDeferSystemPromptToResume?.(false);
					}
					try {
						this.assertEpoch(epoch);
						if (signal?.aborted) throw abortError();
						const resumed = await connection.resumeSession(created.sessionId, cwd, mcpServers, signal);
						this.assertEpoch(epoch);
						if (signal?.aborted) throw abortError();
						session = { sessionId: created.sessionId, ...resumed };
						replaceableSystemPrompt = routed.toolRouting?.channel === "system-append";
					} catch (error) {
						const canFallback = () => !this.disposed && !signal?.aborted && !isAbort(error) &&
							epoch === this.bindingEpoch && isConnectionUsable(connection);
						if (!canFallback()) {
							await connection.discardSession?.(created.sessionId).catch(() => {});
							throw error;
						}
						await connection.discardSession?.(created.sessionId);
						if (!canFallback()) throw error;
						session = await connection.newSession(cwd, signal, mcpServers);
					}
				} else {
					session = await connection.newSession(cwd, signal, mcpServers);
				}
			}
			this.assertEpoch(epoch);
			const mode = this.permissionMode;
			if (!supportsMode(session, mode)) {
				if (restored && saved) { await connection.retireForReplacement?.(key, saved.acpSessionId); await this.ompRemoveSaved(saved.piSessionId, saved.acpSessionId); } else await connection.discardSession?.(session.sessionId);
				throw new AntigravityAcpError("protocol", `Antigravity ${restored ? "restored" : "new"} session did not advertise permission mode '${mode}'; refusing to prompt`);
			}
			if (sessionModes(session)?.currentModeId !== mode) await connection.setMode(session.sessionId, mode, signal);
			if (sessionModes(connection.getSessionState(session.sessionId))?.currentModeId !== mode) {
				throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested permission mode");
			}
			const currentModel = sessionModels(session)?.currentModelId;
			if (currentModel !== acpModelId) await connection.setModel(session.sessionId, acpModelId, signal);
			this.assertEpoch(epoch);
			if (mode !== this.permissionMode) throw new AntigravityAcpError("protocol", "Permission mode changed during session setup; retry the turn");
			const createdBinding: Binding = {
            ompInFlight: false, ompInvalidated: false,
            ompReleaseLease: releaseLease,
            ompExpectedAssistantHasOutput: restored && (saved?.ompExpectedAssistantHasOutput === true ||
              (saved?.ompExpectedAssistantHasOutput === undefined && Boolean(saved?.expectedAssistantFingerprint))),
            relay, delivery, relayBridge, relayFingerprint: relayConfig.fingerprint,
            pendingConversationFingerprint: this.ompMessagesFingerprint([]),
				key,
				route,
				cwd,
				connection,
				initialize,
				session,
				mode,
				instructionsFingerprint: restored
					? (replaceableSystemPrompt ? instructions.fingerprint : saved?.ompInstructionsFingerprint)
					: routed.toolRouting?.channel === "system-append" ? instructions.fingerprint : undefined,
				ompReplaceableSystemPrompt: replaceableSystemPrompt,
				mcpServers,
				ompHotReplacingInstructions: false,
				ompRestoredInstructionDelta: restored && replaceableSystemPrompt && saved?.ompInstructionsFingerprint !== instructions.fingerprint,
				ompCompactionCompletedRev: 0,
				ompCompactionAppliedRev: 0,
				ompToolsRefreshPending: false,
				boundaryUsageRev: 0,
				lastToolBoundaryUsageSource: "none",
				serverManagedObserver: piSessionId && !isCompactionSummaryRoutingId(piSessionId)
					? ompSessionContinuity : undefined,
				needsReconstruction: false,
				modelId: acpModelId,
				messageCount: restored && saved ? saved.messageCount : 0,
				ompCancelledCheckpoint: restored && saved?.ompCancelledCheckpoint === true,
				ompCancelledHadOutput: restored && saved?.ompCancelledHadOutput === true,
				ompForkEvidence: restored ? saved?.ompForkEvidence : undefined,
				ompForkUnconfirmed: restored ? saved?.ompForkUnconfirmed : undefined,
				ompExpectedAssistantNormalized: restored ? saved?.ompExpectedAssistantNormalized : undefined,
				ompConversationFingerprint: restored ? saved?.ompConversationFingerprint : undefined,
				historyFingerprint: restored && saved ? saved.historyFingerprint : this.ompMessagesFingerprint([]),
				ompCompletedModelId: restored ? saved?.acpModelId : undefined,
				expectedAssistantFingerprint: restored ? saved?.expectedAssistantFingerprint : undefined,
				pendingContextCount: 0,
				pendingContextFingerprint: this.ompMessagesFingerprint([]),
				writer,
				permission: undefined,
				pendingTools: new Map(),
				toolBatchTimer: undefined,
				bridge,
				toolFingerprint: this.ompToolsFingerprint(tools),
				omittedTools,
				turnCompletion: undefined,
				abortRequested: false,
				piSessionId,
				restored,
			};
			binding = createdBinding;
			const retainedDelivery = this.retainedDelivery.get(key);
			if (retainedDelivery !== undefined) createdBinding.delivery.adopt(retainedDelivery.entries);
            (binding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(binding.session.sessionId, model.contextWindow);
            if (leaseLost) throw new AntigravityAcpError('protocol', 'ACP session ownership was lost during initialization');
			if (!restored) this.clearServerManagedContext(createdBinding);
			if (!createdBinding.ompRestoredInstructionDelta) await this.persistBinding(createdBinding);
			this.assertEpoch(epoch);
			this.resolvedBindings.add(createdBinding);
			this.retainedDelivery.delete(key);
			void connection.process.exited.then(() => {
				const completion = createdBinding.ompAdmissionCompletion ?? createdBinding.turnCompletion;
				const retiring = createdBinding.ompDropPromise;
				if (!this.disposed && !retiring && this.resolvedBindings.has(createdBinding)) {
					this.clearServerManagedContext(createdBinding);
				}
				void Promise.resolve(retiring ?? completion).then(() => createdBinding.ompReleaseLease?.()).catch(() => {});
				cancelPermission(createdBinding);
				cancelPiTools(createdBinding, "Antigravity process exited before Pi returned the tool result", !completion);
				this.resolvedBindings.delete(createdBinding);
				void bridge?.close().catch(() => undefined);
				void relayBridge?.close().catch(() => undefined);
				const current = this.bindings.get(key);
				if (current) void current.then((value) => {
					if (value === createdBinding && this.bindings.get(key) === current && !createdBinding.ompInvalidated) this.bindings.delete(key);
				}).catch(() => undefined);
			}).catch(() => undefined);
			return createdBinding;
		} catch (error) {
			if (session?.sessionId && !restored) {
              if (piSessionId) await this.ompRemoveSaved(piSessionId, session.sessionId).catch(() => {});
              if (route.kind === "shadow") await closeAcpSession(connection, session.sessionId);
              try { await connection.discardSession?.(session.sessionId); } catch {}
            }
            await Promise.allSettled([connection.close(), bridge?.close() ?? Promise.resolve(), relayBridge?.close() ?? Promise.resolve()]);
            await releaseLease?.();
			throw error;
		}
	}

	private ompBeginForkTurn(
		binding: Binding, context: Context, unseenStart: number, retry: boolean, seeded: boolean,
	): PendingForkTurn {
		const turn: PendingForkTurn = {
			messageId: undefined, continuedPhysicalPrompt: false, anchorInvalidated: false,
			sawMutedOrHiddenActivity: false, explicitAbort: false,
			cancellationUnsafe: seeded || binding.ompUnabsorbedToolBoundary === true || binding.delivery.open().length > 0,
		};
		const evidence = binding.ompForkEvidence;
		if (!evidence || turn.cancellationUnsafe) return turn;
		if (evidence.kind === "cancelled-base") {
			if (retry) {
				turn.base = evidence;
				turn.rebase = binding.ompForkBaseRebase;
			}
		} else if (unseenStart === binding.messageCount + 1 && context.messages.length === unseenStart + 1 &&
			context.messages[unseenStart]?.role === "user" && binding.ompConversationFingerprint &&
			binding.expectedAssistantFingerprint && binding.ompExpectedAssistantNormalized && binding.ompCompletedModelId) {
			turn.base = { kind: "cancelled-base", messageId: evidence.messageId, base: {
				messageCount: binding.messageCount, historyFingerprint: binding.historyFingerprint,
				conversationFingerprint: binding.ompConversationFingerprint, acpModelId: binding.ompCompletedModelId,
				expectedAssistantFingerprint: binding.expectedAssistantFingerprint,
				expectedAssistantNormalized: binding.ompExpectedAssistantNormalized,
			} };
			turn.rebase = { ompPrunedCheckpoint: binding.ompPrunedCheckpoint, ompImageCheckpoint: binding.ompImageCheckpoint };
		}
		return turn;
	}

	private ompSafeCancelledBase(binding: Binding): CancelledBase | undefined {
		const turn = binding.ompPendingForkTurn;
		if (!turn?.base || turn.cancellationUnsafe || turn.anchorInvalidated || turn.continuedPhysicalPrompt ||
			turn.sawMutedOrHiddenActivity || binding.writer?.message.content.length || binding.ompUnabsorbedToolBoundary ||
			binding.permission || binding.pendingTools.size || binding.delivery.open().length) return undefined;
		return turn.base;
	}

	private ompInvalidateForkEvidence(binding: Binding): void {
		if (binding.ompPendingForkTurn) binding.ompPendingForkTurn.anchorInvalidated = true;
		if (!binding.ompForkEvidence) return;
		binding.ompForkEvidence = undefined;
		binding.ompForkBaseRebase = undefined;
		// An in-flight checkpoint has no anchor. An outstanding save reconciles
		// its own result before permitting confirmation or child publication.
		if (binding.ompInFlight || binding.ompSavingForkEvidence) return;
		const owner = this.bindings.get(binding.key);
		const id = binding.session.sessionId;
		if (!owner) return;
		binding.ompForkInvalidation = owner.then(current => {
			if (this.bindings.get(binding.key) !== owner || current !== binding) return false;
			return this.ompClearStoredEvidence(binding, id);
		});
	}

	private async ompClearStoredEvidence(binding: Binding, id: string): Promise<boolean> {
		if (!this.sessionStore || !binding.piSessionId || binding.ompInvalidated || binding.session.sessionId !== id) return false;
		try {
			return await this.sessionStore.clearForkEvidenceIfMatches(binding.piSessionId, id);
		} catch {
			await this.ompRemoveSaved(binding.piSessionId, id).catch(() => undefined);
			return false;
		}
	}

	private async persistCompletedTurn(
		binding: Binding, catalogModelId: string, stopReason: PromptResponse["stopReason"],
		usage: PromptUsageResult,
	): Promise<Persistence> {
		const clean = (stopReason === "end_turn" || stopReason === "max_tokens" || stopReason === "max_turn_requests") &&
			!binding.needsReconstruction && !binding.ompCompactionInvalidated && !binding.ompInvalidated;
		const turn = binding.ompPendingForkTurn;
		binding.ompForkEvidence = clean && turn && !turn.anchorInvalidated && !binding.ompUnabsorbedToolBoundary &&
			binding.ompExpectedAssistantHasOutput && binding.messageCount > 0 && isCanonicalForkMessageId(turn.messageId)
			? { kind: "completed", messageId: turn.messageId } : undefined;
		binding.ompForkBaseRebase = undefined;
		const lastActive = Date.now();
		const confirming = clean && stopReason === "end_turn" && binding.ompForkUnconfirmed === true;
		const { persisted, retained } = await this.persistBinding(binding, lastActive, confirming);
		if (confirming && persisted && retained && !binding.ompInvalidated && !binding.needsReconstruction) {
			binding.ompForkUnconfirmed = undefined;
		}
		const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		if (!clean || !routed.promptWithMinUsageRev || usage.contextTokensSource !== "server" || (usage.contextTokens ?? 0) <= 0) {
			this.clearServerManagedContext(binding);
			binding.lastCommittedContextTokensSource = "estimate";
			return { persisted, retained };
		}
		if (binding.connection.process.alive && !binding.ompInvalidated && !binding.needsReconstruction) {
			// Live occupancy belongs to the warm ACP process even when its disk row was evicted.
			binding.lastCommittedContextTokensSource = "server";
			const { serverManagedObserver: observer, piSessionId } = binding;
			if (persisted && retained && observer && piSessionId) {
				observer.setServerManagedMark(piSessionId, { catalogModelId, cwd: binding.cwd, wireMode: binding.mode, lastActive });
			}
		}
		// A queued duplicate still needs the completion proof when the disk row was evicted.
		return { persisted, retained };
	}

	private async persistBinding(binding: Binding, lastActive = Date.now(), confirming = false): Promise<Persistence> {
		// Shadow checkpoints are transport state only. They never enter the OMP
		// session store, never advance the main checkpoint and never touch the
		// main prompt path; only a main binding may write this record.
		if (binding.route.kind === "shadow" || !binding.piSessionId || binding.ompInvalidated) return { persisted: false, retained: false };
		if (binding.needsReconstruction) {
			await binding.connection.retireForReplacement?.(binding.key, binding.session.sessionId);
			await this.ompRemoveSaved(binding.piSessionId, binding.session.sessionId);
			return { persisted: false, retained: false };
		}
		if (!this.sessionStore) return { persisted: false, retained: false };
		const priorEvidence = binding.ompForkEvidence;
		const evidence = !binding.ompInFlight ? priorEvidence : undefined;
		const checkpoint: SavedSessionRecord = {
			...(evidence ? { ompForkEvidence: evidence } : {}),
			...(binding.ompForkUnconfirmed && !confirming ? { ompForkUnconfirmed: true } : {}),
			piSessionId: binding.piSessionId,
			acpSessionId: binding.session.sessionId,
			acpModelId: binding.ompInFlight ? binding.modelId : binding.ompCompletedModelId ?? binding.modelId,
			ompCheckpointVersion: checkpointVersion(binding),
			ompInFlight: binding.ompInFlight === true,
			ompExpectedAssistantHasOutput: binding.ompExpectedAssistantHasOutput === true,
			ompCancelledCheckpoint: binding.ompCancelledCheckpoint === true,
			ompCancelledHadOutput: binding.ompCancelledHadOutput === true,
			...(binding.ompExpectedAssistantNormalized ? { ompExpectedAssistantNormalized: binding.ompExpectedAssistantNormalized } : {}),
			...(binding.instructionsFingerprint ? { ompInstructionsFingerprint: binding.instructionsFingerprint } : {}),
			...(binding.ompConversationFingerprint ? { ompConversationFingerprint: binding.ompConversationFingerprint } : {}),
			cwd: binding.cwd,
			messageCount: binding.messageCount,
			historyFingerprint: binding.historyFingerprint,
			...(binding.expectedAssistantFingerprint
				? { expectedAssistantFingerprint: binding.expectedAssistantFingerprint }
				: {}),
			lastActive,
		};
		let retained: boolean;
		binding.ompSavingForkEvidence = Boolean(evidence);
		try {
			retained = (await this.sessionStore.save(checkpoint)) !== false;
		} catch (error) {
			// The registry may have been atomically replaced before the save
			// reported a lock error. Keep the proof only if the old row survived.
			if (this.ompCompletedAdmissions.has(binding.key)) {
				const stored = await this.sessionStore.get(checkpoint.piSessionId).catch(() => undefined);
				this.ompReconcileCompletedAdmission(binding.key, stored);
			}
			// A failed in-flight write can leave the preceding clean anchor on disk.
			if (priorEvidence && !binding.ompForkEvidence) await this.ompClearStoredEvidence(binding, checkpoint.acpSessionId);
			throw error;
		} finally {
			binding.ompSavingForkEvidence = false;
		}
		if (retained && evidence && !binding.ompForkEvidence) {
			retained = await this.ompClearStoredEvidence(binding, checkpoint.acpSessionId);
		}
		this.ompReconcileCompletedAdmission(binding.key, checkpoint);
		return { persisted: true, retained };
	}

	private ompReconcileCompletedAdmission(key: string, checkpoint: Parameters<AcpSessionStore["save"]>[0] | undefined): void {
		const snapshot = this.ompCompletedAdmissions.get(key);
		if (snapshot && (checkpoint?.ompCheckpointVersion !== snapshot.ompCheckpointVersion || checkpoint.ompInFlight !== false || checkpoint.ompCancelledCheckpoint ||
			snapshot.acpSessionId !== checkpoint.acpSessionId || snapshot.messageCount !== checkpoint.messageCount ||
			snapshot.historyFingerprint !== checkpoint.historyFingerprint ||
			snapshot.ompCompletedModelId !== checkpoint.acpModelId ||
			snapshot.expectedAssistantFingerprint !== checkpoint.expectedAssistantFingerprint)) {
			this.ompCompletedAdmissions.delete(key);
		}
	}

	private requestPiTool(
		binding: Binding | undefined,
		invocation: PiToolInvocation,
	): Promise<CallToolResult> {
		if (binding?.ompPendingForkTurn) binding.ompPendingForkTurn.cancellationUnsafe = true;
		// A hidden seed turn must never execute a bridged tool, side or main.
		binding?.ompSeedGuard?.rejectTool();
		// BTW side turns declare the catalog only to keep the prompt cache warm;
		// the prompt itself says tool calls are discarded without execution.
		if (binding?.route.kind === "shadow") {
			return Promise.resolve({
				content: [{ type: "text", text: "Tools are not available in this ephemeral side turn; the call was discarded." }],
				isError: true,
			});
		}
		if (!binding?.writer || binding.writer.finished || binding.permission || binding.abortRequested) {
			return Promise.resolve({
				content: [{ type: "text", text: "Pi cannot accept this tool call in the current turn" }],
				isError: true,
			});
		}
		return new Promise<CallToolResult>((resolve) => {
			let release: (() => void) | undefined;
			try {
				release = binding.connection.holdPromptWatchdog(binding.session.sessionId);
				const held = release;
				binding.pendingTools.set(invocation.id, { invocation, resolve: (result) => { held(); resolve(result); } });
				binding.writer?.toolCall(invocation.id, invocation.name, invocation.arguments);
				if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
				binding.toolBatchTimer = setTimeout(() => {
					binding.toolBatchTimer = undefined;
					this.yieldToolBoundary(binding);
				}, TOOL_BATCH_MS);
				binding.toolBatchTimer.unref();
			} catch {
				binding.pendingTools.delete(invocation.id);
				release?.();
				resolve({ content: [{ type: "text", text: "Pi could not accept the tool call" }], isError: true });
			}
		});
	}

	private ompHasPermissionLoop(binding: Binding | undefined): binding is Binding {
		return binding !== undefined && binding.route.kind !== "shadow" &&
			!isCompactionSummaryRoutingId(binding.route.routingId);
	}

	private requestPermission(
		binding: Binding | undefined,
		request: RequestPermissionRequest,
	): Promise<RequestPermissionResponse> {
		if (binding?.ompSeedGuard && request.sessionId === binding.session.sessionId) binding.ompSeedGuard.rejectTool();
		if (binding?.ompPendingForkTurn && request.sessionId === binding.session.sessionId) binding.ompPendingForkTurn.cancellationUnsafe = true;
		if (!this.ompHasPermissionLoop(binding) ||
			!binding.writer || binding.writer.finished || binding.permission || binding.abortRequested ||
			request.sessionId !== binding.session.sessionId) {
			return Promise.resolve({ outcome: { outcome: "cancelled" } });
		}
		const id = crypto.randomUUID();
		return new Promise<RequestPermissionResponse>((resolve) => {
			const timer = setTimeout(() => {
				if (binding.permission?.id !== id) return;
				binding.permission = undefined;
				resolve({ outcome: { outcome: "cancelled" } });
			}, PERMISSION_TIMEOUT_MS);
			timer.unref();
			binding.permission = { id, request, resolve, timer };
			try {
				binding.writer?.toolCall(id, PERMISSION_TOOL_NAME, { requestId: id });
				this.yieldToolBoundary(binding);
			} catch {
				clearTimeout(timer);
				if (binding.permission?.id === id) binding.permission = undefined;
				resolve({ outcome: { outcome: "cancelled" } });
			}
		});
	}

	private consumeUpdate(binding: Binding | undefined, notification: SessionNotification): void {
		if (!binding) return;
		const update = notification.update;
		if (notification.sessionId !== binding.session.sessionId) {
			// The peer can emit updates while TierConnection is still acquiring
			// the child lease, before forkSession has returned its ID to us.
			if (binding.ompForkPreparing && update.sessionUpdate === "compaction_update" && update.status === "completed") {
				(binding.ompCompactedCandidates ??= new Set()).add(notification.sessionId);
			}
			return;
		}
		if (binding.ompPendingForkTurn && (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update" ||
			update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk")) {
			binding.ompPendingForkTurn.cancellationUnsafe = true;
		}
		if (notification.update.sessionUpdate === "compaction_update" || notification.update.sessionUpdate === "compaction_summary_chunk") {
			if (update.sessionUpdate === "compaction_update" && update.status === "completed") {
				this.ompInvalidateForkEvidence(binding);
			}
			if (binding.permission || binding.pendingTools.size > 0) {
				binding.needsReconstruction = true;
				binding.ompCompactionInvalidated = true;
				this.clearServerManagedContext(binding);
			} else if (notification.update.sessionUpdate === "compaction_update" && notification.update.status === "completed") {
				binding.ompCompactionCompletedRev += 1;
			}
			return;
		}
		const seedGuard = binding.ompSeedGuard;
		if (seedGuard) {
			// A hidden seed turn only acknowledges. Anything else — a tool call,
			// or text that will fail the exact OK check — ends it immediately.
			const update = notification.update;
			if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") seedGuard.appendText(update.content.text);
			else if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") seedGuard.noteThought(update.content.text);
			else if (update.sessionUpdate === "usage_update") seedGuard.noteActivity();
			else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") seedGuard.rejectTool();
		}
		if (!binding.ompHotReplacingInstructions &&
			(notification.update.sessionUpdate === "config_option_update" || notification.update.sessionUpdate === "current_mode_update") &&
			this.confirmedMode(binding) !== this.permissionMode) {
			binding.writer?.fail(new AntigravityAcpError("protocol", "Antigravity changed the permission mode unexpectedly; session closed"), false);
			void this.invalidateBinding(binding).catch(() => undefined);
			return;
		}
		if (!binding.writer) return;
		for (const activity of mapSessionUpdate(notification)) {
			if (activity.type === "text") binding.writer.text(activity.delta);
			else if (activity.type === "thought") binding.writer.thinking(activity.delta);
			// ACP tool and plan status are UI activity, not model reasoning.
		}
	}

	private async ompRemoveSaved(piSessionId: string, acpSessionId: string): Promise<void> {
		const key = `sid:${piSessionId}`;
		if (this.ompCompletedAdmissions.get(key)?.acpSessionId === acpSessionId) this.ompCompletedAdmissions.delete(key);
		if (typeof this.sessionStore?.removeIfMatches === "function") await this.sessionStore.removeIfMatches(piSessionId, acpSessionId);
		else await this.sessionStore?.remove(piSessionId);
	}
	private retainDelivery(binding: Binding, contextFingerprint = binding.pendingContextFingerprint): void {
		const entries = binding.delivery.settledOpen();
		if (entries.length > 0) this.retainedDelivery.set(binding.key, {
			entries,
			contextCount: binding.pendingContextCount,
			contextFingerprint,
		});
	}

        private async dropBinding(key: string, binding: Binding, removeSaved = false): Promise<void> {
          if (removeSaved && !binding.ompInvalidated) {
            binding.ompInvalidated = true;
            this.clearServerManagedContext(binding);
          }
          if (binding.ompDropPromise) {
            await binding.ompDropPromise;
            // The first drop already discarded a sessionless binding. Only a
            // later explicit removal of a persisted mapping still has work.
            if (binding.piSessionId && removeSaved) {
              await binding.connection.retireForReplacement?.(key, binding.session.sessionId);
              await this.ompRemoveSaved(binding.piSessionId, binding.session.sessionId);
            }
            return;
          }
          const dropping = (async () => {
            const current = this.bindings.get(key);
            this.resolvedBindings.delete(binding);
            cancelPermission(binding);
            cancelPiTools(binding, 'Antigravity session closed before Pi returned the tool result');
            try {
              if (!binding.piSessionId) {
                await this.discardBindingSession(binding);
              } else if (removeSaved) {
                await binding.connection.retireForReplacement?.(key, binding.session.sessionId);
                await this.ompRemoveSaved(binding.piSessionId, binding.session.sessionId);
              }
            } finally {
              await Promise.allSettled([binding.connection.close(), binding.bridge?.close() ?? Promise.resolve(), binding.relayBridge?.close() ?? Promise.resolve()]);
              await binding.ompReleaseLease?.(true);
              if (current && (await current) === binding && this.bindings.get(key) === current) this.bindings.delete(key);
            }
          })();
          binding.ompDropPromise = dropping;
          await dropping;
        }
        // A shadow owns its ACP session but no OMP store row. Free it through
        // `session/close` when the agent advertises it, then always discard the
        // recovery copy and close the connection/lease in the caller.
        private async discardBindingSession(binding: Binding): Promise<void> {
          const sessionId = binding.session.sessionId;
          if (binding.route.kind === "shadow") await closeAcpSession(binding.connection, sessionId);
          await binding.connection.discardSession?.(sessionId);
        }
        private confirmedMode(binding: Binding): string | undefined {
		return sessionModes(binding.connection.getSessionState(binding.session.sessionId))?.currentModeId;
	}

	private assertDispatchReady(binding: Binding): void {
		if (binding.ompInvalidated || !isConnectionUsable(binding.connection)) {
			throw new AntigravityAcpError("protocol", "ACP session closed before prompt dispatch");
		}
		if (binding.mode !== this.permissionMode || this.confirmedMode(binding) !== this.permissionMode) {
			throw new AntigravityAcpError("protocol", "Permission mode changed before prompting; retry the turn");
		}
	}

	private async noteContinuationInstructions(binding: Binding, context: Context): Promise<void> {
		if (binding.instructionsFingerprint !== instructionFingerprint(context)) {
			// Replaceable resume-slot sessions keep the in-flight prompt immutable
			// and hot-replace Slot 2 on the next turn without retiring the session.
			if (binding.ompReplaceableSystemPrompt) return;
			// Legacy channels have no system-update RPC. Finish this immutable prompt, then rebuild;
			// do not persist a fingerprint claiming the new instructions reached ACP.
			binding.needsReconstruction = true;
			this.clearServerManagedContext(binding);
			await binding.connection.retireForReplacement?.(binding.key, binding.session.sessionId);
			if (binding.piSessionId) await this.ompRemoveSaved(binding.piSessionId, binding.session.sessionId);
		}
	}

	private async invalidateBinding(binding: Binding): Promise<void> {
		if (binding.turnCompletion) abortTurn(binding);
		await this.dropBinding(binding.key, binding, true);
	}

	private createConnection(options: AntigravityConnectionOptions): AntigravityAcpConnection {
		this.assertActive();
		const connection = this.connectionFactory(options);
		this.activeConnections.add(connection);
		void connection.process.exited.then(() => this.activeConnections.delete(connection)).catch(() => undefined);
		return connection;
	}

	private assertEpoch(epoch: number): void {
		this.assertActive();
		if (epoch !== this.bindingEpoch) throw new AntigravityAcpError("process_exit", "Antigravity session was closed during setup");
	}

	private assertActive(): void {
		if (this.disposed) throw new AntigravityAcpError("process_exit", "Antigravity ACP runtime is closed");
	}
}

export async function authenticateForCredential(
	connection: AntigravityAcpConnection,
	initialize: InitializeResponse,
	apiKey: string | undefined,
	signal?: AbortSignal,
): Promise<void> {
	const key = usableApiKey(apiKey);
	if (!key) return;
	const method = initialize.authMethods?.find((candidate) => {
		const meta = candidate._meta as Record<string, unknown> | null | undefined;
		return "api-key" in (meta ?? {}) || /api key/iu.test(candidate.name);
	});
	if (!method) throw new AntigravityAcpError("auth", "Antigravity ACP did not advertise API-key authentication");
	await connection.authenticate({ methodId: method.id, _meta: { "api-key": key } }, signal);
}

interface AcpPromptParts {
	prompt: ContentBlock[];
	seedSteps?: ContentBlock[][];
	messageCount: number;
	estimatedContextTokens: number;
}

function adaptPromptBlocks(blocks: readonly TransferBlock[], capabilities: PromptCapabilities | undefined): ContentBlock[] {
	const output: ContentBlock[] = [];
	for (const block of blocks) {
		if (block.type === "image") {
			if (capabilities?.image !== true) {
				throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise image input");
			}
			if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
				throw new AntigravityAcpError("invalid_input", "ACP image prompt block is missing data or mimeType");
			}
			output.push({ type: "image", data: block.data, mimeType: block.mimeType });
			continue;
		}
		if (block.type === "resource") {
			const resource = block.resource;
			if (!resource) continue;
			if (capabilities?.embeddedContext !== true) {
				if ("text" in resource) output.push({ type: "text", text: resource.text });
				continue;
			}
			output.push({ type: "resource", resource });
			continue;
		}
		if (block.type === "text" && typeof block.text === "string") {
			output.push({ type: "text", text: block.text });
			continue;
		}
		throw new AntigravityAcpError("invalid_input", `Unsupported ACP prompt block type '${block.type}'`);
	}
	return output;
}

function adaptPromptToCapabilities(parts: PromptParts, initialize: InitializeResponse): AcpPromptParts {
	const capabilities = initialize.agentCapabilities?.promptCapabilities;
	return {
		messageCount: parts.messageCount,
		estimatedContextTokens: parts.estimatedContextTokens,
		prompt: adaptPromptBlocks(parts.prompt, capabilities),
		seedSteps: parts.seedSteps ? parts.seedSteps.map(step => adaptPromptBlocks(step, capabilities)) : undefined,
	};
}

function hasUsableLocalAuth(health: AntigravityAuthHealth): boolean {
	return health.status === "api-key-env" || health.status === "oauth-refreshable" || health.status === "gcp-adc";
}

function supportsResumeCapability(initialize: InitializeResponse): boolean {
	// ACP v1 advertises resume as a capability object, not a literal boolean.
	return Boolean(initialize.agentCapabilities?.sessionCapabilities?.resume);
}

function supportsMode(session: SessionState, mode: PermissionMode): boolean {
	return sessionModes(session)?.availableModes.some((candidate) => candidate.id === mode) === true;
}

function permissionView(permission: PendingPermission): PermissionView {
	const call = permission.request.toolCall;
	const details = {
		kind: call.kind,
		locations: call.locations,
		content: call.content,
		rawInput: call.rawInput,
	};
	const visibleDetails = JSON.stringify(details, null, 2).slice(0, 8_000);
	return {
		id: permission.id,
		title: `${call.title ?? "Antigravity requests permission"}\n\n${visibleDetails}`,
		options: permission.request.options.map((option) => ({
			id: option.optionId,
			label: option.name,
			kind: option.kind,
		})),
	};
}

function findPermissionResult(context: Context, requestId: string): PermissionToolResult | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role !== "toolResult" ||
			message.toolName !== PERMISSION_TOOL_NAME ||
			message.toolCallId !== requestId
		) {
			continue;
		}
		const details = message.details as Partial<PermissionToolResult> | undefined;
		if (
			details?.kind === PERMISSION_RESULT_KIND &&
			details.requestId === requestId &&
			typeof details.cancelled === "boolean"
		) {
			return details as PermissionToolResult;
		}
		// A missing/disabled tool or malformed output is an immediate denial,
		// never an implicit approval and never a hung ACP request.
		return {
			kind: PERMISSION_RESULT_KIND,
			requestId,
			cancelled: true,
		};
	}
	return undefined;
}

type FingerprintMemo = (value: unknown, compute: () => string) => string;

function messagesFingerprint(messages: Context["messages"], systemMemo?: FingerprintMemo): string {
	const fingerprints = messages.map(message => messageFingerprint(message, systemMemo));
	return createHash("sha256").update(fingerprints.join("\n")).digest("hex");
}

function messageFingerprint(message: Context["messages"][number], systemMemo?: FingerprintMemo): string {
	let value: unknown;
	if (message.role === "user") {
		value = { role: message.role, content: message.content };
	} else if (message.role === "assistant") {
		value = {
			role: message.role,
			provider: message.provider,
			model: message.model,
			content: message.content,
		};
	} else if (message.role === "system") {
		value = {
			role: message.role,
			content: message.content,
			sections: message.sections,
			toolsAdded: message.toolsAdded,
			toolsRemoved: message.toolsRemoved,
		};
	} else {
		value = {
			role: message.role,
			toolCallId: message.toolCallId,
			toolName: message.toolName,
			content: message.content,
			isError: message.isError,
		};
	}
	const compute = () => createHash("sha256").update(canonicalJson(value)).digest("hex"); return message.role === "system" && systemMemo ? systemMemo(value, compute) : ompMessageFingerprintMemo(message, value, compute);
}

function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, child]) => child !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

// `session/close` frees a side session server-side when the agent advertises
// `sessionCapabilities.close`. It is optional: process close remains the
// fallback and must never depend on this RPC succeeding.
async function closeAcpSession(connection: AntigravityAcpConnection, sessionId: string): Promise<void> {
	try { await connection.closeSession?.(sessionId); } catch { /* process close still frees it */ }
}

function shadowBindingKey(parentRoutingId: string): string {
	return `shadow:${parentRoutingId}`;
}

// The side context is main history, an ephemeral `developer` instruction and
// the latest question. Tool result identity participates; the host's prune
// marker, provider metadata and timestamps do not enter the fingerprint.
interface SideMessage {
	role: string;
	content: unknown;
	toolName?: string;
	toolCallId?: string;
	isError?: boolean;
	prunedAt?: unknown;
}

interface SideLayout {
	fingerprints: readonly string[];
	/** Leading main-history messages, before the ephemeral scaffold. */
	mainLength: number;
	scaffold: readonly string[];
	question: string;
	trailingQuestion: boolean;
}

function shadowMessageFingerprint(message: SideMessage): string {
	const value = message.role === "toolResult"
		? { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, content: message.content, isError: message.isError }
		: { role: message.role, content: message.content };
	return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function sideLayout(side: readonly SideMessage[]): SideLayout {
	const fingerprints = side.map(shadowMessageFingerprint);
	let questionIndex = side.length - 1;
	while (questionIndex >= 0 && side[questionIndex]!.role !== "user") questionIndex--;
	if (questionIndex < 0) throw new Error("No user message to send to Antigravity ACP");
	let scaffoldStart = questionIndex;
	while (scaffoldStart > 0 && side[scaffoldStart - 1]!.role === "developer") scaffoldStart--;
	return {
		fingerprints,
		mainLength: scaffoldStart,
		scaffold: fingerprints.slice(scaffoldStart, questionIndex),
		question: fingerprints[questionIndex]!,
		trailingQuestion: questionIndex === side.length - 1,
	};
}

type ShadowPlan =
	| { kind: "seed" }
	| { kind: "delta"; unseenStart: number }
	| { kind: "retry" }
	| { kind: "rebuild"; reason: ShadowRebuildReason };

function commonPrefixLength(left: readonly string[], right: readonly string[]): number {
	const limit = Math.min(left.length, right.length);
	let index = 0;
	while (index < limit && left[index] === right[index]) index++;
	return index;
}

function sameFingerprints(left: readonly string[], right: readonly string[]): boolean {
	return left.length === right.length && commonPrefixLength(left, right) === left.length;
}

// Longest-common-prefix dispatch. Growth sends the unseen suffix, a replaced
// last question is a new request, an identical replacement is the only retry,
// and any deeper divergence or uncertain delivery rebuilds the shadow.
function planShadowDispatch(
	checkpoint: ShadowCheckpoint | undefined,
	layout: SideLayout,
	current: { modelId: string; mode: PermissionMode; instructions: string },
	mainMessages: readonly SideMessage[],
): ShadowPlan {
	if (!checkpoint) return { kind: "seed" };
	if (checkpoint.kind === "uncertain") return { kind: "rebuild", reason: checkpoint.reason };
	if (checkpoint.modelId !== current.modelId || checkpoint.mode !== current.mode) {
		return { kind: "rebuild", reason: "model-or-mode-change" };
	}
	if (checkpoint.instructions !== current.instructions) return { kind: "rebuild", reason: "instructions" };
	if (!layout.trailingQuestion) return { kind: "rebuild", reason: "rewind" };
	const savedMain = checkpoint.fingerprints.slice(0, checkpoint.absorbed);
	const savedScaffold = checkpoint.fingerprints.slice(checkpoint.absorbed, checkpoint.fingerprints.length - 1);
	const newMain = layout.fingerprints.slice(0, layout.mainLength);
	if (commonPrefixLength(savedMain, newMain) !== savedMain.length &&
		(layout.mainLength < checkpoint.absorbed || !checkpoint.mainCheckpoint?.hasToolResults ||
			matchPrunedHistoryCheckpoint(checkpoint.mainCheckpoint, mainMessages.slice(0, checkpoint.absorbed),
				(_message, index) => layout.fingerprints[index]!).kind !== "matched")) {
		return { kind: "rebuild", reason: "rewind" };
	}
	// A changed ephemeral instruction cannot be updated mid-conversation.
	if (!sameFingerprints(savedScaffold, layout.scaffold)) return { kind: "rebuild", reason: "instructions" };
	if (layout.mainLength === savedMain.length && checkpoint.fingerprints[checkpoint.fingerprints.length - 1] === layout.question) {
		return { kind: "retry" };
	}
	return { kind: "delta", unseenStart: savedMain.length };
}

function mergeUsage(target: PromptUsageResult, add: PromptUsageResult): PromptUsageResult {
	return {
		...target,
		input: target.input + add.input,
		output: target.output + add.output,
		cacheRead: target.cacheRead + add.cacheRead,
		cacheWrite: target.cacheWrite + add.cacheWrite,
		totalTokens: target.totalTokens + add.totalTokens,
		cost: {
			input: target.cost.input + add.cost.input,
			output: target.cost.output + add.cost.output,
			cacheRead: target.cost.cacheRead + add.cost.cacheRead,
			cacheWrite: target.cost.cacheWrite + add.cost.cacheWrite,
			total: target.cost.total + add.cost.total,
		},
		...(add.reasoning === undefined ? {} : { reasoning: (target.reasoning ?? 0) + add.reasoning }),
	};
}

function findToolResult(
	context: Context,
	toolCallId: string,
	toolName: string,
): ToolResultMessage | undefined {
	for (let index = context.messages.length - 1; index >= 0; index--) {
		const message = context.messages[index];
		if (
			message?.role === "toolResult" &&
			message.toolCallId === toolCallId &&
			message.toolName === toolName
		) {
			return message;
		}
	}
	return undefined;
}

function toMcpToolResult(message: ToolResultMessage): CallToolResult {
	return {
		content: message.content.map((block) =>
			block.type === "text"
				? { type: "text" as const, text: block.text }
				: { type: "image" as const, data: block.data, mimeType: block.mimeType },
		),
		isError: message.isError,
	};
}

function cancelPermission(binding: Binding): void {
	if (!binding.permission) return;
	clearTimeout(binding.permission.timer);
	binding.permission.resolve({ outcome: { outcome: "cancelled" } });
	binding.permission = undefined;
}

function instructionFingerprint(context: Context): string {
	return createHash("sha256").update(stableSystemInstructions(context)).digest("hex");
}

function abortTurn(binding: Binding): void {
	binding.abortRequested = true;
	cancelPermission(binding);
	// Cancellation must not erase a settled result that never reached ACP; the
	// next turn can still deliver it. Intentional disposal still resets.
	cancelPiTools(binding, "Pi turn was aborted before returning the tool result", false);
}

function cancelPiTools(binding: Binding, reason: string, resetDelivery = true): void {
	binding.relay.cancelAll(reason);
	if (resetDelivery) binding.delivery.reset();
	if (binding.toolBatchTimer) clearTimeout(binding.toolBatchTimer);
	binding.toolBatchTimer = undefined;
	for (const pending of binding.pendingTools.values()) {
		pending.resolve({ content: [{ type: "text", text: reason }], isError: true });
	}
	binding.pendingTools.clear();
}

async function raceAuthentication<T>(
	step: Promise<T>,
	authentication: Promise<void>,
): Promise<{ authenticated: true } | { authenticated: false; value: T }> {
	return Promise.race([
		step.then((value) => ({ authenticated: false as const, value })),
		authentication.then(() => ({ authenticated: true as const })),
	]);
}

// A live agy process never refreshes its OAuth token; the first model call
// after expiry fails auth before anything streams. The stream re-dispatches
// once on a fresh process, and the rebuild reseeds history from OMP, so an
// idle hour costs one seamless retry instead of a sign-in error.
class AcpAuthReplay extends Error {
	constructor() {
		super("Antigravity auth expired mid-session; replaying once on a fresh process");
	}
}

function isProcessReplayFailure(error: unknown): boolean {
	const classified = classifyAcpFailure(error);
	if (classified instanceof AcpFailure && classified.code === "auth") return true;
	// A long-lived agy process can lose a previously selected model key after a
	// background fetchAvailableModels refresh (e.g. "unknown model key ...").
	// Replaying once on a fresh process reloads the model catalog cleanly.
	const message = error instanceof Error ? error.message : String(error);
	return /\bunknown model key\b/i.test(message);
}

function quotaFromEvidence(
	text: string,
	capture?: { terminal?: string; apiDetail?: string; refusedDetail?: string },
): { resetAt?: string } | undefined {
	return quotaExhaustion(text)
		?? (capture?.terminal ? quotaExhaustion(capture.terminal) : undefined)
		?? (capture?.refusedDetail ? quotaExhaustion(capture.refusedDetail) : undefined)
		?? (capture?.apiDetail ? quotaExhaustion(capture.apiDetail) : undefined);
}

function extractStandaloneWarningBanner(text: string): string | undefined {
	const trimmed = text.replace(/\r\n?/gu, "\n").trim();
	if (!trimmed.startsWith("⚠ ") || trimmed.length <= 2 || trimmed.includes("\n")) return undefined;
	return trimmed;
}

function hasSubstantiveOutput(content: readonly { type: string; text?: string }[]): boolean {
	return content.some(block => block.type === "toolCall" || (block.type === "text" && (block.text?.trim().length ?? 0) > 0));
}

// agy banners dropped from the stream still explain the failure: classify the
// captured detail so the turn ends with the real cause (auth, quota, server).
// The writer's failure context must reach this classification: without it the
// quota hint is appended first and the writer's later reclassification can
// never surface a prompt rejection.
function captureFailure(
	capture: { terminal?: string; apiDetail?: string; refusedDetail?: string },
	context?: AcpFailureContext,
	seed?: SeedStepMeta,
	hadOutput = false,
): AcpFailure {
	const fixedTerminal = isFixedTerminalNotice(capture.terminal) ? capture.terminal : undefined;
	const detail = capture.refusedDetail ?? capture.apiDetail ?? (fixedTerminal ? "" : capture.terminal ?? "");
	if (detail) {
		const classified = classifyAcpFailure(new Error(detail), context);
		if (classified instanceof AcpFailure) {
			if (!seed) return classified;
			// API detail can quote the transcript. Emit only a recognized cause
			// that the stream writer can still classify without the raw detail.
			return new AcpFailure(classified.code, `Antigravity ended history seed step ${seed.stepIndex}/${seed.stepCount} with its own error banner: ${acpFailureHint(classified.code)}`,
				classified.requiresCompaction ? { requiresCompaction: true } : undefined);
		}
	}
	if (fixedTerminal) {
		const classified = classifyAcpFailure(new Error(fixedTerminal), context);
		const code = classified instanceof AcpFailure ? classified.code : "server";
		const message = seed
			? `Antigravity ended history seed step ${seed.stepIndex}/${seed.stepCount} with its own error banner (${fixedTerminal})`
			: `Antigravity ended the turn with its own error banner (${fixedTerminal})${hadOutput ? "" : " and produced no output"}`;
		return new AcpFailure(code, message,
			classified instanceof AcpFailure && classified.requiresCompaction ? { requiresCompaction: true } : undefined);
	}
	if (seed) {
		return new AcpFailure("server", `Antigravity ended history seed step ${seed.stepIndex}/${seed.stepCount} with its own error banner`);
	}
	// Unlike free-form API detail, the notice filter only sets terminal on
	// exact known banners. Preserve their specific network/credits diagnosis.
	return new AcpFailure("server", `Antigravity ended the turn with its own error banner (${capture.terminal ?? "error"})${hadOutput ? "" : " and produced no output"}`);
}

function isAbort(error: unknown): boolean {
	return error instanceof AntigravityAcpError
		? error.code === "aborted"
		: error instanceof DOMException && error.name === "AbortError";
}
