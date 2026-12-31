import { spawn } from "node:child_process";
import { AcpFailure, acpFailureHint, classifyAcpFailure, isAcpFailure, type AcpFailureContext } from "../acp-errors.ts";
import { isFixedTerminalNotice } from "../agent-notices.ts";
import { ToolRelay, resolveRelayConfig, relayControlTool, projectedMcpName, TOOL_RELAY_CONTROL_NAME } from "./tools/relay.ts";
import { RelayDelivery, RetainedDelivery, pendingDeliveryProofs, hasUndeliveredRelay, relayNoticeCallId,
	type DeliveryBatch, type DeliveryDecision, type DeliveryEntry } from "./tools/delivery.ts";
import { claimContinuation } from "../continuation-claim.ts";
import { drainCancelledTurn, isSteerAbort, steerMode } from "../turn-cancellation.ts";
import { createHistoryFingerprintMemo, createStructuredFingerprintMemo } from "./binding.ts";
import {
	assistantRewriteProof, canonicalJson, contextImageCount, matchHistory, messageFingerprint, messagesFingerprint,
	mintTurnAnchor, assistantMatcher, historyInputError, normalizeHistoryContent, visibleAssistantFingerprint,
	OMP_PROVIDER_IMAGE_BUDGET, planRecovery, readBoundaryId,
	matchHistoryRewrite, type HistoryBoundary, type HistoryMatch,
} from "./history-boundary.ts";
import { captureImageHistoryCheckpoint, matchesImageHistoryCheckpoint, type ImageHistoryCheckpoint } from "./image-history.ts";
import {
	capturePrunedHistoryCheckpoint,
	matchPrunedHistoryCheckpoint,
	type PrefixMismatchInfo,
	type PrunedHistoryCheckpoint,
} from "./pruned-history.ts";
import {
	projectRebuildDiagnosticEvent, type MainRebuildReason, type RebuildDiagnosticEvent,
	type ColdStartReason, type ColdRebuildAttribution, type ForkFallbackReason, type RecoveryObservation,
} from "./rebuild-diagnostic.ts";
export type { MainRebuildReason, RebuildDiagnosticEvent, RebuildMismatchSummary } from "./rebuild-diagnostic.ts";
import { HistorySeedError, HistorySeedGuard, resolveSeedTimeouts, type HistorySeedFailureCode, type HistorySeedRouteKind, type HistorySeedTimeouts } from "./history-seed.ts";
import {
	cleanOmpSystemInstructions,
	ompToolGuidance,
	supportsReplaceableSystemPrompt,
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
} from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";

import {
	clearAntigravityAccountCredentials,
	clearAntigravityCredentials,
	inspectAntigravityAuth,
	isAntigravityLoggedOut,
	resolveAntigravityAccountAcpDirectory,
	resolveAntigravityAccountCliTokenSource,
	resolveAntigravityAcpDirectory,
	resolveAntigravityCliTokenSource,
} from "./acp/antigravity.ts";
import { AcpForkSetupError, AntigravityAcpConnection, classifyRecoveryFailure, type AntigravityConnectionOptions } from "./acp/connection.ts";
import { AccountStore } from "../account-store.ts";
import { isolatedLoginEnv } from "../account-env.ts";
import { abortError, AntigravityAcpError } from "./acp/errors.ts";
import { contextOverflow, parseUsageQuota, quotaExhaustion, type AntigravityQuotaSnapshot } from "../usage-accounting.ts";
import { AcpSessionStore, invalidateHistory, nextDirectory, type SavedBranchCheckpoint, type SavedBranchHistory,
	type SavedSessionRecord } from "../session-store.ts";
import type { NavigationEvidence, OmpProviderSessionState, ServerManagedSessionMark } from "../omp-session-lifecycle.ts";
import { sessionModels, sessionModes, type AcpModelInfo, type AcpNewSessionResponse, type SessionState } from "./acp/session-state.ts";
import {
	PERMISSION_RESULT_KIND,
	PERMISSION_TOOL_NAME,
	accountAuthMarker,
	isInvalidAccountAuthMarker,
	parseAccountAuthMarker,
	sharedDaemonCredentialFingerprint,
	usableApiKey,
} from "./constants.ts";
export { MANAGED_AUTH_MARKER, PERMISSION_RESULT_KIND, PERMISSION_TOOL_NAME, accountAuthMarker, isInvalidAccountAuthMarker, isManagedAuthMarker, parseAccountAuthMarker, usableApiKey } from "./constants.ts";
import { mapSessionUpdate } from "./acp/events.ts";
import { AgyAuthUrlParser, agyAuthorizationCode } from "./acp/login.ts";
import { resolveManagedAgyCli, verifyManagedAgyCli } from "./agy-cli.ts";
import { ensureAntigravityAcpReady } from "./managed.ts";
import { resolveLoginBinary, resolveLoginCommand } from "./launch.ts";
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
import {
	DEFAULT_MAX_VIDEO_FRAME_BYTES,
	NO_MEDIA,
	VIDEO_FRAME_ENVELOPE_RESERVE_BYTES,
	isOmpMediaBlock,
	mediaPayloadChars,
	mediaPromptBlock,
	mediaSupport,
	type MediaSupport,
} from "./media.ts";
import { resolveSessionRoute, type SessionRoute } from "./routing.ts";
import { PiEventWriter } from "./stream/pi-events.ts";
import { usageFromPrompt, type PromptUsageResult } from "../usage.ts";
import { RuntimeMetrics } from "./status.ts";
import { createQuotaWorkingDirectory } from "./acp/quota.ts";

interface OmpQuotaRequest {
	epoch: number;
	owner: string;
	controller: AbortController;
	subscribers: number;
	snapshot: Promise<AntigravityQuotaSnapshot>;
}

const PERMISSION_TIMEOUT_MS = 120_000;
const TOOL_BATCH_MS = 100;

// Host tools that open a prompt the user must interact with. Their yield
// must not wait for the batch timer: the host opens the prompt while the
// stream is still live, which is what binds focus to its first input.
const INTERACTIVE_TOOL_NAMES: Record<string, true> = { ask: true };

// OMP passes its routing identity beside the Pi stream options. The complete Pi
// option object stays intact; only these adapter-only fields are read here.
export interface OmpStreamOptions extends Omit<SimpleStreamOptions, "reasoning" | "toolChoice"> {
	reasoning?: ThinkingLevel | string;
	oneOff?: boolean;
	/** OMP accepts more selectors than Pi. Only explicit disablement changes projection. */
	toolChoice?: SimpleStreamOptions["toolChoice"] | "any" | "required"
		| { type: "function" | "tool"; name: string }
		| { type: "function"; function: { name: string } }
		| { type: "computer" };
	/** Owning main routing id for an OMP side (`/btw`) request. */
	parentSessionId?: string;
	/** OMP prompt cache key; carried through unchanged. */
	promptCacheKey?: string;
	accountId?: string;
	/** Lifecycle operations for this request's owning provider state. */
	ompSessionContinuity?: OmpSessionContinuity;
	ompNavigation?: NavigationEvidence;
	ompArtifactsDir?: string;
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
	finalOutput?: "none" | "identified" | "unidentified";
	messageId: string | undefined;
	anchorInvalidated: boolean;
	sawMutedOrHiddenActivity: boolean;
}

interface PendingForkTurn extends OmpModelPromptEvidence {
	explicitAbort: boolean;
}

type ActiveMainTurnOutcome =
	| { kind: "handled" }
	| { kind: "queue"; invalidatedReason?: MainRebuildReason };

type MainForkOutcome =
	| { kind: "adopted"; unseenStart: number }
	| { kind: "fallback"; reason: ForkFallbackReason; excludeSource?: boolean };
type Persistence = { persisted: boolean; retained: boolean };

// Each queued request holds a cursor at its arrival. Only completions after
// that cursor can block it, even if other requests finish before its turn.
interface AdmissionCursor {
	completion?: { identity: AdmissionIdentity; next: AdmissionCursor };
}

interface Binding {
	ompRecord?: SavedSessionRecord;
	ompHistory?: SavedBranchHistory;
	ompNavigation?: NavigationEvidence;
	ompArtifactsDir?: string;
	ompAdmission?: AdmissionIdentity;
	ompRestoredPlan?: { match: HistoryMatch; remaining: readonly HistoryMatch[] };
	ompRecoveryFallback?: RecoveryObservation["fallback"];
	ompExecuting?: boolean;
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
	ompForkUnconfirmed?: true;
	ompPendingForkTurn?: PendingForkTurn;
	ompForkInvalidation?: Promise<boolean>;
	ompSavingForkEvidence?: boolean;
	ompForkPreparing?: boolean;
	ompCompactedCandidates?: Set<string>;
	key: string;
	route: SessionRoute;
	/** Owns the underlying prompt, which may outlive a delivered tool answer. */
	oneOff?: AbortController;
	accountId?: string;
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
	ompYieldFinish?: () => void;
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

function branchAt(record: SavedSessionRecord, id: string): { checkpoint: SavedBranchCheckpoint; history: SavedBranchHistory } | undefined {
	const directory = record.ompDirectory;
	if (!directory) return undefined;
	if (id === record.acpSessionId) return { checkpoint: record, history: directory.active };
	const parked = directory.parked.find(branch => branch.acpSessionId === id);
	return parked && { checkpoint: parked, history: parked.history };
}

interface AdmissionIdentity extends CommittedBaselineView {
	readonly routingId: string;
	readonly navigationEpoch: number;
	readonly modelId: string;
}

interface CompletedTurnAdmission extends CommittedBaselineView {
	readonly admission?: AdmissionIdentity;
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
	takeStepUsage?: (sessionId: string) => NonNullable<PromptResponse["usage"]> | undefined;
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

const LOGIN_URL_START_TIMEOUT_MS = 60_000;

interface AgyInteractiveLogin {
	onUrl: (url: string) => void;
	promptForCode: (signal: AbortSignal) => Promise<string>;
}

export interface RunAgyOptions {
	env?: NodeJS.ProcessEnv;
	signal?: AbortSignal;
	timeoutMs: number;
	bin?: string;
	interactive?: AgyInteractiveLogin;
	urlStartTimeoutMs?: number;
}

/** Official sign-in: the agy CLI's own `agy login`. The CLI and `agy acp`
 * share the credential store selected by the login environment (the system
 * keyring by default, or the isolated profile's file store). `--status` exits
 * 0 when signed in. With `--no-browser` the CLI prints the Google URL and
 * reads the pasted authorization code (or callback URL) from stdin. */
export function runAgy(args: string[], options: RunAgyOptions): Promise<number> {
	return new Promise((resolve, reject) => {
		const deadline = AbortSignal.any([
			AbortSignal.timeout(options.timeoutMs),
			...(options.signal ? [options.signal] : []),
		]);
		const piped = options.interactive !== undefined;
		const env = options.env ?? process.env;
		const login = resolveLoginCommand(args, env, process.platform, options.bin);
		const child = spawn(login.command, [...login.args], {
			stdio: piped ? ["pipe", "pipe", "pipe"] : "ignore",
			env,
			signal: deadline,
			windowsHide: true,
			...(login.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
		});
		const prompt = new AbortController();
		let settled = false;
		let announced = false;
		let urlTimer: ReturnType<typeof setTimeout> | undefined;

		const clearUrlTimer = () => {
			if (urlTimer !== undefined) {
				clearTimeout(urlTimer);
				urlTimer = undefined;
			}
		};
		const finish = (settle: () => void, kill = false) => {
			if (settled) return;
			settled = true;
			clearUrlTimer();
			prompt.abort();
			settle();
			if (kill) {
				try { child.kill(); } catch { /* Already exited. */ }
			}
		};
		const fail = (error: AntigravityAcpError) => finish(() => reject(error), true);

		child.stdin?.on("error", () => { child.kill(); });

		const startPrompt = (url: string) => {
			if (!options.interactive || announced) return;
			announced = true;
			clearUrlTimer();
			try {
				options.interactive.onUrl(url);
			} catch {
				fail(new AntigravityAcpError("auth", "Unable to display the Google sign-in URL."));
				return;
			}
			let pending: Promise<string>;
			try {
				pending = options.interactive.promptForCode(prompt.signal);
			} catch {
				fail(new AntigravityAcpError("auth", "Antigravity login was cancelled before an authorization code was provided."));
				return;
			}
			void pending
				.then((input) => {
					if (settled) return;
					let code: string;
					try {
						code = agyAuthorizationCode(input);
					} catch (error) {
						fail(error instanceof AntigravityAcpError
							? error
							: new AntigravityAcpError("auth", "The pasted authorization code is invalid."));
						return;
					}
					const stdin = child.stdin;
					if (!stdin || stdin.destroyed || stdin.writableEnded) {
						fail(new AntigravityAcpError("auth", "The Antigravity CLI closed its input before the authorization code was submitted."));
						return;
					}
					try {
						stdin.write(`${code}\n`);
						stdin.end();
					} catch {
						fail(new AntigravityAcpError("auth", "The Antigravity CLI closed its input before the authorization code was submitted."));
					}
				})
				.catch(() => {
					fail(new AntigravityAcpError("auth", "Antigravity login was cancelled before an authorization code was provided."));
				});
		};

		if (piped && options.interactive) {
			const stdoutParser = new AgyAuthUrlParser();
			const stderrParser = new AgyAuthUrlParser();
			const consume = (parser: AgyAuthUrlParser, chunk: Buffer | string, end = false) => {
				if (settled || announced) return;
				try {
					const url = parser.push(chunk, end);
					if (url) startPrompt(url);
				} catch (error) {
					fail(error instanceof AntigravityAcpError
						? error
						: new AntigravityAcpError("auth", "Antigravity CLI output could not be parsed."));
				}
			};
			child.stdout?.on("data", (chunk: Buffer) => consume(stdoutParser, chunk));
			child.stderr?.on("data", (chunk: Buffer) => consume(stderrParser, chunk));
			child.stdout?.on("end", () => consume(stdoutParser, "", true));
			child.stderr?.on("end", () => consume(stderrParser, "", true));
			urlTimer = setTimeout(() => {
				fail(new AntigravityAcpError("auth", "Timed out waiting for the Antigravity CLI to print a Google sign-in URL."));
			}, options.urlStartTimeoutMs ?? LOGIN_URL_START_TIMEOUT_MS);
		}

		child.on("error", (error) => {
			if (options.signal?.aborted) {
				finish(() => reject(abortError()));
				return;
			}
			finish(() => reject(new AntigravityAcpError("auth", `Unable to run \`agy ${args.join(" ")}\`: ${(error as Error).message}`)));
		});
		child.on("exit", (code) => {
			if (options.signal?.aborted) {
				finish(() => reject(abortError()));
				return;
			}
			finish(() => resolve(code ?? 1));
		});
	});
}

function wantsManualLogin(): boolean {
	const mode = process.env.OMP_ACP_LOGIN_MODE?.trim().toLowerCase();
	if (mode === "manual") return true;
	if (mode === "browser") return false;
	if (process.env.SSH_CONNECTION || process.env.SSH_CLIENT || process.env.SSH_TTY) return true;
	return process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

function isRefreshableCliTokenBytes(bytes: Buffer): boolean {
	try {
		const parsed: unknown = JSON.parse(bytes.toString("utf8"));
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return false;
		const token = (parsed as Record<string, unknown>).token;
		if (!token || typeof token !== "object" || Array.isArray(token)) return false;
		const refreshToken = (token as Record<string, unknown>).refresh_token;
		return typeof refreshToken === "string" && refreshToken.length > 0;
	} catch {
		return false;
	}
}

/** Copies an isolated profile/account CLI token into both ACP app-data trees
 * (the legacy `<home>/antigravity-acp` and agy 1.6+ `<home>/.gemini/antigravity-acp`).
 * Skips targets newer than the source so a refresh written by the server is not
 * overwritten by a stale CLI copy. */
export function syncAntigravityAccountCliToken(geminiHome: string, options: { respectLogoutMarker?: boolean } = {}): boolean {
	const directories = [join(geminiHome, "antigravity-acp"), resolveAntigravityAccountAcpDirectory(geminiHome)];
	const respectLogoutMarker = options.respectLogoutMarker === true;
	const loggedOut = () => respectLogoutMarker && directories.some(directory => isAntigravityLoggedOut(directory));
	if (loggedOut()) return false;
	const regularStat = (file: string): fs.Stats | undefined => {
		try {
			const stat = fs.statSync(file);
			return stat.isFile() ? stat : undefined;
		} catch {
			return undefined;
		}
	};
	const installed: string[] = [];
	const removeInstalled = () => {
		for (const installedTarget of installed) {
			try { fs.rmSync(installedTarget, { force: true }); } catch {}
		}
		installed.length = 0;
	};
	const writeTokenAtomic = (directory: string, target: string, bytes: Buffer, stat: fs.Stats): boolean => {
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const temporary = `${target}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temporary, bytes, { mode: 0o600 });
			try { fs.utimesSync(temporary, stat.atime, stat.mtime); } catch {}
			fs.renameSync(temporary, target);
			installed.push(target);
			if (loggedOut()) {
				removeInstalled();
				return false;
			}
			return true;
		} finally {
			fs.rmSync(temporary, { force: true });
		}
	};
	const source = resolveAntigravityAccountCliTokenSource(geminiHome);
	let sourceStat: fs.Stats | undefined;
	let token: Buffer | undefined;
	try {
		const stat = fs.statSync(source);
		if (stat.isFile()) {
			const bytes = fs.readFileSync(source);
			if (isRefreshableCliTokenBytes(bytes)) {
				sourceStat = stat;
				token = bytes;
			}
		}
	} catch {}
	let copied = false;
	let syncedTargets = 0;
	if (sourceStat !== undefined && token !== undefined) {
		for (const directory of directories) {
			if (loggedOut()) {
				removeInstalled();
				return false;
			}
			const target = join(directory, "antigravity-oauth-token");
			try {
				const targetStat = fs.statSync(target);
				if (targetStat.isFile()) {
					const existingBytes = fs.readFileSync(target);
					if (isRefreshableCliTokenBytes(existingBytes)) {
						if (targetStat.mtimeMs > sourceStat.mtimeMs) continue;
						if (targetStat.mtimeMs === sourceStat.mtimeMs && existingBytes.equals(token)) {
							syncedTargets += 1;
							continue;
						}
					}
				}
			} catch {}
			try {
				if (!writeTokenAtomic(directory, target, token, sourceStat)) return false;
				copied = true;
				syncedTargets += 1;
			} catch {}
		}
	}
	if (loggedOut()) {
		removeInstalled();
		return false;
	}
	if (syncedTargets === directories.length) return copied;
	const legacyAcpDir = directories[0]!;
	const homeAcpDir = directories[1]!;
	const legacyAcpToken = join(legacyAcpDir, "antigravity-oauth-token");
	const homeAcpToken = join(homeAcpDir, "antigravity-oauth-token");
	const readEntry = (dir: string, file: string) => {
		const stat = regularStat(file);
		if (!stat) return undefined;
		try {
			const bytes = fs.readFileSync(file);
			return { dir, file, stat, bytes, valid: isRefreshableCliTokenBytes(bytes) };
		} catch {
			return undefined;
		}
	};
	const legacy = readEntry(legacyAcpDir, legacyAcpToken);
	const home = readEntry(homeAcpDir, homeAcpToken);
	type MirrorSide = NonNullable<typeof legacy>;
	let pair: { src: MirrorSide; dstDir: string; dst: string; dstBytes?: Buffer } | undefined;
	if (legacy?.valid && !home?.valid) {
		pair = { src: legacy, dstDir: homeAcpDir, dst: homeAcpToken, dstBytes: home?.bytes };
	} else if (home?.valid && !legacy?.valid) {
		pair = { src: home, dstDir: legacyAcpDir, dst: legacyAcpToken, dstBytes: legacy?.bytes };
	} else if (legacy?.valid && home?.valid) {
		if (legacy.stat.mtimeMs > home.stat.mtimeMs) {
			pair = { src: legacy, dstDir: homeAcpDir, dst: homeAcpToken, dstBytes: home.bytes };
		} else if (home.stat.mtimeMs > legacy.stat.mtimeMs) {
			pair = { src: home, dstDir: legacyAcpDir, dst: legacyAcpToken, dstBytes: legacy.bytes };
		}
	}
	if (pair && !loggedOut()) {
		const { src, dstDir, dst, dstBytes } = pair;
		const unchanged = dstBytes !== undefined && dstBytes.equals(src.bytes);
		if (!unchanged) {
			try {
				if (!writeTokenAtomic(dstDir, dst, src.bytes, src.stat)) return false;
			} catch {}
		}
	}
	return copied;
}

// `agy login` writes its CLI token under HOME. The ACP server, health
// inspection and account email read the token under `<accountHome>/antigravity-acp`,
// so copy it there before verification.
function syncCliTokenToAcp(env: NodeJS.ProcessEnv, accountHome?: string): void {
	if (accountHome) {
		syncAntigravityAccountCliToken(accountHome);
		return;
	}
	const source = resolveAntigravityCliTokenSource(env);
	const directory = resolveAntigravityAcpDirectory(env);
	try {
		const sourceStat = fs.statSync(source);
		if (!sourceStat.isFile()) return;
		const token = fs.readFileSync(source);
		if (!isRefreshableCliTokenBytes(token)) return;
		const target = join(directory, "antigravity-oauth-token");
		try {
			const targetStat = fs.statSync(target);
			if (targetStat.isFile()) {
				const existingBytes = fs.readFileSync(target);
				if (isRefreshableCliTokenBytes(existingBytes)) {
					if (targetStat.mtimeMs > sourceStat.mtimeMs) return;
					if (targetStat.mtimeMs === sourceStat.mtimeMs && existingBytes.equals(token)) return;
				}
			}
		} catch {}
		fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
		const temporary = `${target}.${randomUUID()}.tmp`;
		try {
			fs.writeFileSync(temporary, token, { mode: 0o600 });
			try { fs.utimesSync(temporary, sourceStat.atime, sourceStat.mtime); } catch {}
			fs.renameSync(temporary, target);
		} finally {
			fs.rmSync(temporary, { force: true });
		}
	} catch { /* Verification below reports a missing login. */ }
}

export class AntigravityRuntime {
          private readonly ompSystemMemo = createStructuredFingerprintMemo();
          private readonly ompToolsMemo = createStructuredFingerprintMemo();
          private ompMessagesFingerprint(messages: Context["messages"]): string { return messagesFingerprint(messages, this.ompSystemMemo); }
          private ompMessageFingerprint(message: Context["messages"][number]): string { return messageFingerprint(message, this.ompSystemMemo); }
	private ompCaptureHistory(binding: Binding, messages: Context["messages"], active: boolean): void {
		const fingerprint = (message: Context["messages"][number]) => this.ompMessageFingerprint(message);
		const pruned = capturePrunedHistoryCheckpoint(messages, fingerprint, { assistantProof: assistantRewriteProof });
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
		if ((!pruned?.hasToolResults && !pruned?.hasAssistantRewrites && !images) || count === 0 || prefix.length !== count ||
			current === accepted || baseline.needsReconstruction || baseline.ompInvalidated ||
			(!allowInstructionDelta && (baseline.instructionsFingerprint === undefined || baseline.instructionsFingerprint !== instructionFingerprint(context)))) {
			return NO_HISTORY_REBASE;
		}
		const fingerprint = (message: Context["messages"][number]) => this.ompMessageFingerprint(message);
		return matchHistoryRewrite(pruned, images, prefix, fingerprint, () => contextImageCount(context.messages));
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
		const pruned = capturePrunedHistoryCheckpoint(prefix, message => this.ompMessageFingerprint(message), {
			assistantProof: assistantRewriteProof,
		});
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
          private ompToolsFingerprint(tools: NonNullable<Context["tools"]>): string { return this.ompToolsMemo(tools, () => piToolFingerprint(tools)); }
          private ompRelayConfig(): ReturnType<typeof resolveRelayConfig> {
            const base = resolveRelayConfig();
            return this.ompRelayThresholdMs === undefined
              ? base
              : { ...base, thresholdMs: this.ompRelayThresholdMs, fingerprint: `${base.fingerprint}:test:${this.ompRelayThresholdMs}` };
          }
          private ompRelayCollision(tools: NonNullable<Context["tools"]>, relayConfig: ReturnType<typeof resolveRelayConfig>): string | undefined {
            if (!relayConfig.enabled) return undefined;
            return tools.find(tool => projectedMcpName(tool.name) === TOOL_RELAY_CONTROL_NAME)?.name;
          }
          private ompCanSyncTools(binding: Binding, tools: NonNullable<Context["tools"]>, relayConfig = this.ompRelayConfig()): boolean {
            if (binding.relayFingerprint !== relayConfig.fingerprint) return false;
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
          private ompSyncTools(binding: Binding, tools: NonNullable<Context["tools"]>, relayConfig = this.ompRelayConfig()): void {
            const relayCollision = this.ompRelayCollision(tools, relayConfig);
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
            binding.relayFingerprint = relayConfig.fingerprint;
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
            const deliveryMedia = mediaSupport(binding.ompCatalogModelId ?? binding.modelId, binding.initialize.agentCapabilities?.promptCapabilities);
            for (let i = unseenStart; i < context.messages.length; i++) {
              const message = context.messages[i]!;
              if (message.role === "user") newUserRequest = true;
              if (message.role === "toolResult" && binding.delivery.matchesArrival(message, (item) => toMcpToolResult(item, deliveryMedia, binding.ompArtifactsDir))) arriving.add(message.toolCallId);
            }
            return binding.delivery.decide({
              promptLive: binding.turnCompletion !== undefined,
              reusable: !binding.needsReconstruction && !binding.ompCompactionInvalidated && !binding.abortRequested,
              prefixIntact,
              newUserRequest,
              arriving,
              images: binding.initialize.agentCapabilities?.promptCapabilities?.image === true,
              media: deliveryMedia,
            });
          }
	private ompAssistantMatches(binding: Binding, message: Context["messages"][number] | undefined): boolean {
		if (message?.role !== "assistant" || !binding.expectedAssistantFingerprint) return false;
		// Empty and interrupted turns have their own state, not a visible proof.
		if (binding.ompExpectedAssistantHasOutput === false || binding.ompCancelledCheckpoint) {
			return this.ompMessageFingerprint(message) === binding.expectedAssistantFingerprint;
		}
		return assistantMatcher(message)?.(binding.expectedAssistantFingerprint, binding.ompExpectedAssistantNormalized) ?? false;
	}

	private readonly bindings = new Map<string, Promise<Binding>>();
	private readonly authReplayedWriters = new WeakSet<PiEventWriter>();
	private readonly resolvedBindings = new Set<Binding>();
	private readonly retainedDelivery = new RetainedDelivery();
	recordRecovery?: (value: RecoveryObservation) => void;
	private disposed = false;
	private closePromise: Promise<void> | undefined;
	private bindingEpoch = 0;
	private readonly activeConnections = new Set<AntigravityAcpConnection>();
	private readonly connectionAccounts = new WeakMap<AntigravityAcpConnection, string | undefined>();
	private readonly queues = new Map<string, Promise<void>>();
	private readonly activeShadowKeys = new Set<string>();
	// A clean checkpoint can outlive its process while the queue drains.
	private readonly ompCompletedAdmissions = new Map<string, CompletedTurnAdmission>();
	private readonly queuedAdmissions = new Map<string, AdmissionCursor>();
	private modeChanges = Promise.resolve();

	private readonly connectionFactory: AntigravityConnectionFactory;
	private accountStore: AccountStore | undefined;
	private currentAccountId: string | undefined;

	setAccountStore(store: AccountStore | undefined): void { this.accountStore = store; }

	setLoginCliPath(resolve: () => string | undefined): void { this.loginCliPath = resolve; }

	anyAccountReady(): boolean {
		const ready = (status: string) => status === "oauth-refreshable" || status === "gcp-adc";
		if (!this.accountStore) return ready(inspectAntigravityAuth().status);
		if (ready(this.accountStore.primaryHealth().status)) return true;
		return this.accountStore.list().some(a => ready(this.accountStore!.healthOf(a.id).status));
	}

	setCurrentAccount(accountId: string | undefined): void {
		if (this.currentAccountId === accountId) return;
		this.currentAccountId = accountId;
		this.quotaCache = undefined;
		this.quotaCacheOwner = undefined;
		const stale = [...this.resolvedBindings].filter(binding => binding.accountId !== accountId);
		for (const binding of stale) void this.invalidateBinding(binding).catch(() => undefined);
	}

	currentAccount(): string | undefined { return this.currentAccountId; }

	async closeAccount(accountId: string): Promise<void> {
		const matches = (id: string | undefined) => id === accountId || (accountId === "primary" && id === undefined);
		const bindings = [...this.resolvedBindings].filter(binding => matches(binding.accountId));
		await Promise.allSettled(bindings.map(binding => this.invalidateBinding(binding)));
		const connections = [...this.activeConnections].filter(connection => matches(this.connectionAccounts.get(connection)));
		await Promise.allSettled(connections.map(connection => connection.close()));
		if (connections.some(connection => connection.process.alive)) {
			throw new AntigravityAcpError(
				"process_exit",
				"Antigravity ACP is still running; credentials were not removed. Close it and retry logout.",
			);
		}
	}

	private requireKnownAccount(accountId: string): string {
		if (!this.accountStore || accountId === "primary") return accountId;
		if (!this.accountStore.get(accountId)) {
			throw new AntigravityAcpError("auth", `Antigravity account is not registered: ${accountId}`);
		}
		return accountId;
	}

	private selectAccountForRequest(explicit?: string, tried?: ReadonlySet<string>): string | undefined {
		if (explicit) this.requireKnownAccount(explicit);
		if (explicit && !(tried?.has(explicit)) && !(this.accountStore?.isCoolingDown(explicit))) return explicit;
		if (this.currentAccountId && !(tried?.has(this.currentAccountId)) && this.accountStore && !this.accountStore.isCoolingDown(this.currentAccountId)) {
			return this.requireKnownAccount(this.currentAccountId);
		}
		const excluded = tried ? [...tried] : [];
		const next = this.accountStore?.selectAccount(excluded);
		if (next) return next;
		if (this.accountStore && this.accountStore.list().length > 0) {
			throw new AntigravityAcpError("quota", "Antigravity quota exhausted on every account");
		}
		return this.currentAccountId;
	}

	private tryRotateAccount(options: OmpStreamOptions, tried: Set<string>): boolean {
		if (!this.accountStore) return false;
		const current = options.accountId;
		if (!current) return false;
		if (current !== "primary") this.accountStore.markQuotaExhausted(current);
		tried.add(current);
		const next = this.accountStore.selectAccount([...tried]);
		if (!next) return false;
		options.accountId = next;
		if (parseAccountAuthMarker(options.apiKey)) {
			options.apiKey = accountAuthMarker(next);
		}
		this.accountStore.markUsed(next);
		return true;
	}

	private noteQuotaExhausted(options: OmpStreamOptions): void {
		const current = options.accountId;
		if (!this.accountStore || !current || current === "primary" || this.accountStore.isCoolingDown(current)) return;
		try { this.accountStore.markQuotaExhausted(current); } catch { /* a registry write failure must not mask the quota error */ }
	}

	private hasRotationCandidate(options: OmpStreamOptions, tried?: ReadonlySet<string>): boolean {
		if (!this.accountStore) return false;
		const current = options.accountId ?? this.currentAccountId;
		if (current === "primary") return this.accountStore.selectAccount([...(tried ?? [])]) !== undefined;
		if (this.accountStore.list().length < 2) return false;
		const excluded = [...(tried ?? []), ...(current && current !== "primary" ? [current] : [])];
		return this.accountStore.selectAccount(excluded) !== undefined;
	}

	private accountGeminiHomeFor(accountId: string | undefined): string | undefined {
		if (!this.accountStore) return undefined;
		if (!accountId || accountId === "primary") return this.accountStore.primaryProfileHome();
		if (!this.accountStore.get(accountId)) {
			throw new AntigravityAcpError("auth", `Antigravity account is not registered: ${accountId}`);
		}
		return this.accountStore.homeOf(accountId);
	}
	private readonly ensureAgent: boolean;
	private loginCliPath: (() => string | undefined) | undefined;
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
				tools: options.oneOff === true && options.toolChoice === "none" ? [] : getCurrentTools(transcript.messages),
			};
			// The fingerprint hint depends on the routed instruction channel, so
			// each run path sets it once the binding's routing is known.
			const rotationTried = new Set<string>();
			if (isInvalidAccountAuthMarker(options.apiKey)) {
				throw new AntigravityAcpError("auth", "Antigravity account marker is invalid");
			}
			const rotationHint = parseAccountAuthMarker(options.apiKey) ?? options.accountId ?? this.currentAccountId;
			const requestedAccountId = this.selectAccountForRequest(rotationHint, rotationTried);
			const requestOptions: OmpStreamOptions = { ...options, accountId: requestedAccountId };
			if (options.oneOff === true) {
				requestOptions.sessionId = requestOptions.parentSessionId = undefined;
				requestOptions.ompNavigation = requestOptions.ompSessionContinuity = undefined;
			}
			const route = resolveSessionRoute(requestOptions.sessionId, requestOptions.parentSessionId);
			// Report positions in the caller's transcript. Only the runtime's
			// continuation coordinates use the collapsed system message.
			const invalid = historyInputError(context.messages);
			const dispatch = invalid
				? this.rejectInvalidHistory(invalid, route, resolvedContext, requestOptions)
				: route.kind === "shadow"
					? this.runShadow(route, model, resolvedContext, requestOptions, writer, rotationTried)
					: this.runQueued(model, resolvedContext, requestOptions, writer, rotationTried);
			const replayAcrossAccounts = async (firstError: unknown): Promise<void> => {
				let error: unknown = firstError;
				const bound = (this.accountStore?.list().length ?? 1) + 1;
				for (let attempt = 0; attempt < bound; attempt++) {
					const cause = error instanceof AcpAuthReplay ? error.original : error;
					if (isQuotaFailure(cause)) {
						if (writer.message.content.length > 0 || !this.tryRotateAccount(requestOptions, rotationTried)) throw cause;
					} else if (!(error instanceof AcpAuthReplay)) {
						throw error;
					}
					try {
						if (route.kind === "shadow") await this.runShadow(route, model, resolvedContext, requestOptions, writer, rotationTried);
						else await this.runQueued(model, resolvedContext, requestOptions, writer, rotationTried);
						return;
					} catch (next) {
						error = next;
					}
				}
				throw new AntigravityAcpError("quota", "Antigravity quota exhausted on every account");
			};
			void dispatch.catch((error: unknown) => {
				if (options.oneOff === true && (writer.finished || options.signal?.aborted)) {
					if (!writer.finished) writer.fail(error, true);
					return;
				}
				if (error instanceof AcpAuthReplay || isQuotaFailure(error)) {
					void replayAcrossAccounts(error).catch((replayError: unknown) => writer.fail(replayError, options.signal?.aborted === true || isAbort(replayError)));
					return;
				}
				writer.fail(error, options.signal?.aborted === true || isAbort(error));
			});
		} catch (error) {
			writer.fail(error, options.signal?.aborted === true || isAbort(error));
		}
		return writer;
	}

	async discoverModels(apiKey: string | undefined, signal?: AbortSignal, accountId?: string, tried?: ReadonlySet<string>): Promise<AcpModelInfo[]> {
		this.assertActive();
		if (isInvalidAccountAuthMarker(apiKey)) throw new AntigravityAcpError("auth", "Antigravity account marker is invalid");
		const epoch = this.bindingEpoch;
		if (signal?.aborted) throw abortError();
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		if (signal?.aborted) throw abortError();
		this.assertEpoch(epoch);
		const resolvedAccountId = this.selectAccountForRequest(parseAccountAuthMarker(apiKey) ?? accountId, tried);
		const connection = this.createConnection({
			cwd: process.cwd(),
			accountGeminiHome: this.accountGeminiHomeFor(resolvedAccountId),
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
		}, resolvedAccountId);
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
		if (isInvalidAccountAuthMarker(apiKey)) throw new AntigravityAcpError("auth", "Antigravity account marker is invalid");
		if (signal?.aborted) throw abortError();
		const accountId = this.selectAccountForRequest(parseAccountAuthMarker(apiKey) ?? this.currentAccountId);
		const owner = `${sharedDaemonCredentialFingerprint(apiKey)}\u0000${accountId ?? "primary"}`;
		if (this.quotaCacheOwner === owner && this.quotaCache && Date.now() - this.quotaCache.at < 60_000) return this.quotaCache;
		const epoch = this.bindingEpoch;
		let request = [...this.quotaInFlights].find(candidate => candidate.epoch === epoch && candidate.owner === owner && !candidate.controller.signal.aborted);
		if (!request) {
			const controller = new AbortController();
			let created!: OmpQuotaRequest;
			const snapshot = this.ompFetchQuota(apiKey, accountId, controller.signal).then(value => {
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
	private async ompFetchQuota(apiKey: string | undefined, accountId: string | undefined, signal: AbortSignal): Promise<AntigravityQuotaSnapshot> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		if (signal.aborted) throw abortError();
		this.assertEpoch(epoch);
		let sessionId: string | undefined;
		let text = "";
		const quotaCwd = createQuotaWorkingDirectory();
		const quotaOptions = { cwd: quotaCwd, ompPurpose: "quota" as const };
		let connection: ReturnType<typeof this.createConnection>;
		try {
			connection = this.createConnection({
				...quotaOptions,
				accountGeminiHome: this.accountGeminiHomeFor(accountId),
				sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
				promptIdleTimeoutMs: 30_000,
				handlers: {
					onUpdate: ({ sessionId: id, update }) => {
						if (id === sessionId && update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text;
					},
					onPermission: async () => ({ outcome: { outcome: "cancelled" } }),
				},
			}, accountId);
		} catch (error) {
			try { fs.rmSync(quotaCwd, { recursive: true, force: true }); } catch {}
			throw error;
		}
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
					try {
						await connection.close();
					} finally {
						try { fs.rmSync(quotaCwd, { recursive: true, force: true }); } catch {}
					}
				}
			}
		}
	}

	async loginGoogle(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		manualInteraction?: ManualGoogleLoginInteraction,
		accountId?: string,
		tried?: ReadonlySet<string>,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (signal?.aborted) throw abortError();
		if (accountId && tried?.has(accountId)) {
			throw new AntigravityAcpError("auth", "Antigravity account " + accountId + " was already tried in this login");
		}
		const resolution = process.env.OMP_ACP_LOGIN_BIN?.trim()
			? resolveLoginBinary()
			: resolveLoginBinary({ preferred: this.loginCliPath?.() });
		if (resolution.kind === "invalid-explicit") {
			throw new AntigravityAcpError("auth", `OMP_ACP_LOGIN_BIN is missing or not executable: ${resolution.configured}`);
		}
		let loginBin = resolution.kind === "found" ? resolution.binary : undefined;
		if (!loginBin && this.ensureAgent) {
			try {
				await ensureAntigravityAcpReady(onProgress);
			} catch (error) {
				if (signal?.aborted) throw abortError();
				throw new AntigravityAcpError(
					"auth",
					"Google login needs the agy CLI, OMP_ACP_LOGIN_BIN, or runtimeSource auto/managed.",
					{ cause: error },
				);
			}
			const managed = resolveManagedAgyCli();
			if (managed && await verifyManagedAgyCli(managed)) loginBin = managed.binary;
		}
		if (signal?.aborted) throw abortError();
		this.assertEpoch(epoch);
		if (!loginBin) {
			throw new AntigravityAcpError("auth", "Google login needs the agy CLI, OMP_ACP_LOGIN_BIN, or runtimeSource auto/managed.");
		}
		const resolvedAccountId = accountId ?? this.currentAccountId;
		const home = this.accountStore
			? resolvedAccountId && resolvedAccountId !== "primary"
				? this.accountStore.homeOf(resolvedAccountId)
				: this.accountStore.primaryProfileHome()
			: undefined;
		const geminiHome = home ?? this.accountGeminiHomeFor(resolvedAccountId);
		const loginEnv = home
			? isolatedLoginEnv(home, process.env)
			: geminiHome ? { ...process.env, GEMINI_HOME: geminiHome } : undefined;
		const args = (extra: string[]) => ["login", ...extra];
		const status = await runAgy(args(["--status"]), {
			...(loginEnv ? { env: loginEnv } : {}),
			...(signal ? { signal } : {}),
			bin: loginBin,
			timeoutMs: 15_000,
		});
		this.assertEpoch(epoch);
		const freshLogin = manualInteraction !== undefined;
		if (status === 0 && !freshLogin) {
			onProgress?.("Antigravity CLI is already signed in.");
		} else {
			const manual = manualInteraction !== undefined && wantsManualLogin();
			onProgress?.(manual ? "Open the Google sign-in URL and paste the authorization code." : "Complete the Google sign-in in your browser (agy login)...");
			const code = await runAgy(args(manual ? ["--no-browser"] : []), {
				...(loginEnv ? { env: loginEnv } : {}),
				...(signal ? { signal } : {}),
				bin: loginBin,
				timeoutMs: 10 * 60_000,
				...(manual && manualInteraction ? {
					interactive: {
						onUrl: (url: string) => manualInteraction.showAuthorizationUrl(url, "Open this URL in a browser on your local machine, sign in, then paste the authorization code (or the full callback URL) below."),
						promptForCode: (promptSignal: AbortSignal) => manualInteraction.promptForCallback(promptSignal),
					},
				} : {}),
			});
			this.assertEpoch(epoch);
			if (code !== 0) throw new AntigravityAcpError("auth", `\`agy login\` did not complete (exit ${code})`);
		}
		if (home) syncCliTokenToAcp(loginEnv ?? process.env, home);
		else if (status !== 0 || freshLogin) syncCliTokenToAcp(loginEnv ?? process.env);
		let connection: AntigravityAcpConnection | undefined;
		try {
			connection = this.createConnection({
				cwd: process.cwd(),
				...(geminiHome ? { accountGeminiHome: geminiHome } : {}),
				...(loginEnv ? { env: loginEnv } : {}),
			}, resolvedAccountId);
			await connection.initialize(signal);
			this.assertEpoch(epoch);
			const session = await connection.newSession(process.cwd(), signal);
			try { this.assertEpoch(epoch); } finally { await connection.discardSession?.(session.sessionId); }
			this.assertEpoch(epoch);
		} finally {
			await connection?.close();
		}
	}

	async verifyApiKey(
		apiKey: string,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
		accountId?: string,
		tried?: ReadonlySet<string>,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (signal?.aborted) throw abortError();
		if (this.ensureAgent) await ensureAntigravityAcpReady(onProgress);
		if (signal?.aborted) throw abortError();
		this.assertEpoch(epoch);
		const resolvedAccountId = this.selectAccountForRequest(accountId, tried);
		const connection = this.createConnection({
			cwd: process.cwd(),
			accountGeminiHome: this.accountGeminiHomeFor(resolvedAccountId),
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
		}, resolvedAccountId);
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
		if (this.accountStore) clearAntigravityAccountCredentials(this.accountStore.primaryProfileHome());
		else clearAntigravityCredentials();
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
		const settled = await Promise.allSettled(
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
		const processes = settled.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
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
			// A one-off tool answer ends the stream before ACP acknowledges
			// cancellation. Let prompt() enforce its cancellation deadline.
			if (binding.oneOff && binding.turnCompletion) {
				cancelOneOff(binding);
				await binding.turnCompletion;
			}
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
		this.queuedAdmissions.clear();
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

	private async ompTryAdoptFork(
		binding: Binding, source: string, messageId: string, mcpServers: McpServer[], signal?: AbortSignal,
	): Promise<AcpNewSessionResponse> {
		return binding.connection.forkSession({ sessionId: source, cwd: binding.cwd, mcpServers,
			messageId, includeSystemPrompt: binding.ompReplaceableSystemPrompt }, signal);
	}

	private async ompUnload(connection: AntigravityAcpConnection, id: string): Promise<boolean> {
		if (!await connection.closeSupersededSession?.(id)) return false;
		await connection.releaseUnloadedSession?.(id);
		return true;
	}

	private async ompSwitchBranch(
		binding: Binding, match: HistoryMatch, model: AntigravityModel,
		context: Context, tools: NonNullable<Context["tools"]>, setup: BindingInstructions, signal: AbortSignal | undefined, epoch: number,
	): Promise<MainForkOutcome> {
		const connection = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		const parent = binding.session.sessionId;
		const { acpSessionId: source, messageId, boundary: base } = match;
		const revision = binding.ompCompactionCompletedRev;
		const owner = this.bindings.get(binding.key);
		const assertOwner = () => {
			this.assertEpoch(epoch);
			this.assertNavigation(binding.ompNavigation);
			if (signal?.aborted) throw abortError();
			if (!owner || this.bindings.get(binding.key) !== owner || binding.ompInvalidated || !isConnectionUsable(connection)) {
				throw new AntigravityAcpError("protocol", "ACP recovery lost the source session");
			}
		};
		const branch = branchAt(binding.ompRecord!, source)!;
		const forkMedia = mediaSupport(model.id, binding.initialize.agentCapabilities?.promptCapabilities);
		const deliveries = !messageId
			? this.retainedDelivery.restore(binding.key, branch.checkpoint, branch.history.generation, context, (item) => toMcpToolResult(item, forkMedia, binding.ompArtifactsDir)) : [];
		if (!deliveries) throw new AntigravityAcpError("protocol", "Cannot verify the pending tool delivery for this ACP session");
		const resources = await this.ompCreateTools(binding.initialize, tools, () => binding);
		resources.delivery.adopt(deliveries);
		let candidate: string | undefined;
		let temporary = false;
		const compacted = () => binding.ompCompactionCompletedRev !== revision ||
			binding.ompCompactedCandidates?.has(source) || (candidate && binding.ompCompactedCandidates?.has(candidate));
		const protectedIds: string[] = [];
		let published = false;
		let uncertain = false;
		binding.ompForkPreparing = true;
		binding.ompHotReplacingInstructions = true;
		try {
			assertOwner();
			connection.setOmpProjectedToolNames?.(resources.bridge?.projectedToolNames ?? []);
			if (binding.ompReplaceableSystemPrompt) connection.setOmpSystemInstructions?.(setup.text);
			let session: AcpNewSessionResponse | undefined;
			try {
				if (source !== parent) {
					const restored = await this.ompResumeBranch(connection, binding.initialize, source, binding.cwd,
						messageId ? [] : resources.mcpServers, signal, !!messageId);
					if (!restored) return { kind: "fallback", reason: "rpc-failed", excludeSource: true };
					session = restored.session;
					if (!messageId && restored.loaded && branch.checkpoint.ompInstructionsFingerprint !== setup.fingerprint) {
						await this.ompUnload(connection, source);
						return { kind: "fallback", reason: "policy-incompatible" };
					}
					temporary = Boolean(messageId);
					if (!temporary) candidate = source;
					assertOwner();
					if (compacted()) return { kind: "fallback", reason: "compaction-pending" };
				}
				if (messageId) {
					session = await this.ompTryAdoptFork(binding, source, messageId, resources.mcpServers, signal);
					if (!session.sessionId || session.sessionId === parent || session.sessionId === source ||
						(binding.ompRecord && branchAt(binding.ompRecord, session.sessionId))) {
						throw new AntigravityAcpError("protocol", "Conflicting ACP fork identity");
					}
					candidate = session.sessionId;
				}
				assertOwner();
				if (compacted()) return { kind: "fallback", reason: "compaction-pending" };
				if (!session || !supportsMode(session, binding.mode)) return { kind: "fallback", reason: "mode-failed" };
				if (sessionModes(session)?.currentModeId !== binding.mode) await connection.setMode(session.sessionId, binding.mode, signal);
			} catch (error) {
				if (error instanceof AcpForkSetupError) candidate = error.childSessionId;
				assertOwner();
				const failure = classifyRecoveryFailure(error);
				if (failure === "uncertain") throw error;
				if (failure === "unsupported" && messageId && !candidate) return { kind: "fallback", reason: "unsupported" };
				return { kind: "fallback", reason: compacted() ? "compaction-pending" : "rpc-failed" };
			}
			if (connection.process.shared && connection.hasCleanupRegistry?.()) {
				for (const id of temporary ? [parent, source] : [parent]) {
					await connection.protectSupersededSharedSession!(id);
					protectedIds.push(id);
				}
			}
			for (;;) {
				const pending = this.modeChanges;
				await pending;
				if (pending === this.modeChanges) break;
			}
			assertOwner();
			this.assertDispatchReady(binding);
			if (compacted()) return { kind: "fallback", reason: "compaction-pending" };
			if (sessionModes(connection.getSessionState(session.sessionId))?.currentModeId !== binding.mode) {
				return { kind: "fallback", reason: "mode-failed" };
			}
			const prefix = messageId && match.matchedBy !== "exact" ? context.messages.slice(0, base.messageCount) : undefined;
			const historyFingerprint = prefix ? this.ompMessagesFingerprint(prefix) : base.historyFingerprint;
			const pruned = prefix
				? capturePrunedHistoryCheckpoint(prefix, message => this.ompMessageFingerprint(message), { assistantProof: assistantRewriteProof })
				: base.pruned;
			const history: SavedBranchHistory = messageId ? {
				generation: 0, lastUsed: Date.now(), boundaryId: base.boundaryId, pruned, images: base.images,
				anchors: branch.history.anchors.filter(a => a.messageCount <= base.messageCount),
			} : branch.history;
			const target: Binding = {
				...binding, ...resources, session, writer: undefined, ompCompletedModelId: base.acpModelId,
				modelId: sessionModels(connection.getSessionState(session.sessionId))?.currentModelId ?? "",
				messageCount: base.messageCount, historyFingerprint,
				ompConversationFingerprint: prefix && match.matchedBy === "rewrite"
					? this.ompMessagesFingerprint(prefix.filter(message => message.role !== "system")) : base.conversationFingerprint,
				expectedAssistantFingerprint: base.expectedAssistantFingerprint, ompExpectedAssistantNormalized: base.expectedAssistantNormalized,
				ompExpectedAssistantHasOutput: true, ompCancelledCheckpoint: false, ompCancelledHadOutput: false,
				ompToolsRefreshPending: false, ompRestoredInstructionDelta: false, instructionsFingerprint: setup.fingerprint,
				ompForkUnconfirmed: messageId ? true : branch.checkpoint.ompForkUnconfirmed,
				ompPrunedCheckpoint: pruned, ompImageCheckpoint: base.images, ompHistory: history,
				ompCompactionAppliedRev: 0, ompCompactionCompletedRev: 0, ompCatalogModelId: undefined, ompUnabsorbedToolBoundary: false,
				pendingContextCount: base.messageCount, pendingContextFingerprint: historyFingerprint,
				lastCommittedContextTokensSource: undefined, lastToolBoundaryUsageSource: "none", boundaryUsageRev: 0,
			};
			const oldTools = [binding.bridge, binding.relayBridge];
			try {
				await this.ompPublishBranch(target);
			} catch (error) {
				uncertain = target.ompInvalidated || target.ompRecord?.acpSessionId === target.session.sessionId;
				throw error;
			}
			published = true;
			this.clearServerManagedContext(binding);
			const invalidated = binding.ompInvalidated;
			const changed = compacted();
			const compactedIds = binding.ompCompactedCandidates;
			Object.assign(binding, target, { ompInvalidated: invalidated, ompCompactedCandidates: compactedIds });
			connection.setOmpContextWindow?.(session.sessionId, model.contextWindow);
			await Promise.allSettled(oldTools.map(bridge => bridge?.close()));
			await this.ompUnload(connection, parent);
			assertOwner();
			if (changed || binding.ompCompactionCompletedRev > 0) {
				this.ompInvalidateForkEvidence(binding);
				throw new AntigravityAcpError("protocol", "ACP history changed during publication");
			}
			this.assertDispatchReady(binding);
			return { kind: "adopted", unseenStart: base.messageCount + 1 };
		} finally {
			binding.ompForkPreparing = false;
			binding.ompHotReplacingInstructions = false;
			const compactedIds = binding.ompCompactedCandidates;
			binding.ompCompactedCandidates = undefined;
			if (temporary) {
				const unloaded = await this.ompUnload(connection, source);
				if (!unloaded && protectedIds.includes(source)) {
					await connection.releaseSupersededSharedLease?.(source).catch(() => {});
				}
			}
			if (!published) {
				await Promise.allSettled([resources.bridge?.close(), resources.relayBridge?.close()]);
				if (!uncertain) {
					if (protectedIds.includes(parent)) await connection.releaseSupersededSharedLease?.(parent).catch(() => {});
					if (candidate) {
						if (messageId) {
							await connection.closeSupersededSession?.(candidate);
							await connection.discardSession?.(candidate);
						} else await this.ompUnload(connection, candidate);
					}
				}
			}
			for (const id of compactedIds ?? []) {
				if (id !== binding.session.sessionId && binding.ompRecord && branchAt(binding.ompRecord, id)) {
					await this.sessionStore!.clearForkEvidenceIfMatches(binding.piSessionId!, id);
					binding.ompRecord = await this.ompReadDirectory(binding.piSessionId!);
				}
			}
		}
	}

	private async ompPublishBranch(candidate: Binding): Promise<void> {
		const result = await this.persistBinding(candidate);
		if (!result.persisted || !result.retained) throw new AntigravityAcpError("protocol", "ACP branch checkpoint was not retained");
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

	invalidateNavigation(sessionId: string, scope: OmpProviderSessionState): void {
		const binding = this.ompFindLiveBinding(`sid:${sessionId}`);
		if (binding?.serverManagedObserver?.scope === scope) {
			this.clearServerManagedContext(binding);
			binding.serverManagedObserver = undefined;
		}
	}

	private assertNavigation(navigation?: NavigationEvidence): void {
		if (navigation && !navigation.isCurrent()) throw abortError("OMP navigation superseded this request");
	}

	private ompSameAdmission(
		admission: AdmissionIdentity | undefined, context: Context, options: OmpStreamOptions, modelId: string,
	): boolean {
		if (!admission || admission.modelId !== modelId || admission.navigationEpoch !== (options.ompNavigation?.epoch ?? 0) ||
			admission.messageCount !== context.messages.length || admission.routingId !== options.sessionId) return false;
		const evaluation = this.ompEvaluateCommittedPrefix(admission, context);
		return evaluation.prefixFingerprint === admission.historyFingerprint || evaluation.systemDeltaAccepted || evaluation.rebase.matched;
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
		const stepUsage = routed.takeStepUsage?.(binding.session.sessionId);
		if (stepUsage) {
			writer.message.usage = mergeUsage(
				writer.message.usage,
				usageFromPrompt({ stopReason: "end_turn", usage: stepUsage }),
			);
		}
		writer.done("toolUse");
		if (binding.oneOff) cancelOneOff(binding);
		const notifyYield = binding.ompYieldFinish;
		binding.ompYieldFinish = undefined;
		notifyYield?.();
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
		if (promptLive && !binding.abortRequested && this.ompSameAdmission(binding.ompAdmission, context, options, acpModelId)) {
			throw new AntigravityAcpError("invalid_input", "ACP request/continuation is already in progress for this session");
		}
		if (promptLive && !binding.abortRequested && (binding.ompAdmission?.navigationEpoch ?? 0) === (options.ompNavigation?.epoch ?? 0) &&
			binding.modelId === acpModelId && context.messages.length === binding.pendingContextCount) {
			const activeFingerprint = this.ompMessagesFingerprint(context.messages);
			if (activeFingerprint === binding.pendingContextFingerprint ||
				this.ompMatchRebaseHistory(binding, context, context.messages, activeFingerprint, true).matched ||
				this.ompMatchesSystemDelta(context, context.messages, binding.instructionsFingerprint, binding.pendingConversationFingerprint)) {
				throw new AntigravityAcpError("invalid_input", "ACP request/continuation is already in progress for this session");
			}
		}
		const tools = context.tools ?? [];
		const pendingTurn = binding.ompPendingForkTurn;
		const settling = promptLive && pendingTurn?.explicitAbort && !hasContinuation && !binding.ompSeeding &&
			!binding.needsReconstruction;
		const preEnqueueRebuild = this.classifyPreEnqueueRebuild(binding, settling ? binding.modelId : acpModelId,
			tools, Boolean(binding.turnCompletion) && hasContinuation);
		const invalidate = async (reason: MainRebuildReason): Promise<ActiveMainTurnOutcome> => {
			this.recordMainRebuild(binding, reason, context.messages.length);
			await this.invalidateBinding(binding);
			return { kind: "queue", invalidatedReason: reason };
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
					return invalidate(prefixMatches ? "needs-reconstruction" : reason);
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
				binding.ompFallbackContextTokens = estimateContextTokens(context);
				(binding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(binding.session.sessionId, model.contextWindow);
				this.ompSyncTools(binding, tools);
				binding.permission = undefined;
				clearTimeout(pending.timer);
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
				await this.awaitContinuation(binding, writer, options.signal);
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
						binding.ompUnabsorbedToolBoundaryNormalized = visibleAssistantFingerprint(boundary.content);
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
				(binding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(binding.session.sessionId, model.contextWindow);
				this.ompSyncTools(binding, tools);
				const toolMedia = mediaSupport(model.id, binding.initialize.agentCapabilities?.promptCapabilities);
				for (const { pending, message } of results) {
					binding.pendingTools.delete(pending.invocation.id);
					pending.resolve(toMcpToolResult(message as ToolResultMessage, toolMedia, binding.ompArtifactsDir));
				}
				}, () => this.invalidateBinding(binding));
				await this.awaitContinuation(binding, writer, options.signal);
				return { kind: "handled" };
			}
		}
		return queue;
	}

	private async rejectInvalidHistory(
		error: AntigravityAcpError, route: SessionRoute, context: Context, options: OmpStreamOptions,
	): Promise<never> {
		if (options.oneOff === true || route.kind === "shadow") throw error;
		this.assertNavigation(options.ompNavigation);
		const key = options.sessionId ? `sid:${options.sessionId}` : this.findContinuationKey(context);
		const waiting = key && this.ompFindLiveBinding(key);
		// Only the owner of this particular parked result can fail its wait.
		// An unrelated bad request must not interrupt the ongoing turn.
		if (waiting && context.messages.some((m, i) => i >= waiting.pendingContextCount && m.role === "toolResult" &&
			(m.toolName === PERMISSION_TOOL_NAME && m.toolCallId === waiting.permission?.id ||
				waiting.pendingTools.get(m.toolCallId)?.invocation.name === m.toolName))) {
			await claimContinuation(waiting, async () => { throw error; }, () => this.invalidateBinding(waiting));
		}
		throw error;
	}

	private async runQueued(
		model: AntigravityModel, context: Context, options: OmpStreamOptions, writer: PiEventWriter,
		rotationTried?: ReadonlySet<string>,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		const existingKey = options.sessionId ? `sid:${options.sessionId}`
			: options.oneOff === true ? undefined : this.findContinuationKey(context);
		const key = existingKey ?? `ephemeral:${crypto.randomUUID()}`;
		const acpModelId = resolveAcpModelId(model, options.reasoning);

		// Once a prompt returns, its checkpoint may still be saving. Requests
		// arriving in that window must queue instead of updating the binding.
		let coldRebuild: ColdRebuildAttribution | undefined;
		this.assertNavigation(options.ompNavigation);
		const active = this.ompFindLiveBinding(key);
		if (active && ((active.turnCompletion && active.ompTerminalStopReason === undefined) ||
			active.permission || active.pendingTools.size > 0)) {
			await this.modeChanges;
			this.assertEpoch(epoch);
			const outcome = await this.ompHandleActiveMainTurn(active, model, context, options, writer, acpModelId);
			if (outcome.kind === "handled") return;
			if (outcome.invalidatedReason) coldRebuild = { reason: outcome.invalidatedReason };
		}

		const previous = this.queues.get(key);
		let cursor = this.queuedAdmissions.get(key);
		if (previous && !cursor) this.queuedAdmissions.set(key, cursor = {});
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
			this.assertNavigation(options.ompNavigation);
			const completed = previous ? this.ompCompletedAdmissions.get(key) : undefined;
			const target = this.ompSelectAdmissionBaseline(liveBinding, completed);
			const evaluation = target && this.ompEvaluateCommittedPrefix(target, context);
			const duplicate = previous && target && evaluation && target.ompCompletedModelId === acpModelId && !target.ompCancelledCheckpoint &&
				target.expectedAssistantFingerprint && context.messages.length === target.messageCount &&
				(evaluation.prefixFingerprint === target.historyFingerprint || evaluation.systemDeltaAccepted || evaluation.rebase.matched);
			const sameEpoch = (completed?.admission?.navigationEpoch ?? liveBinding?.ompAdmission?.navigationEpoch ?? 0) === (options.ompNavigation?.epoch ?? 0);
			while (cursor?.completion && !this.ompSameAdmission(cursor.completion.identity, context, options, acpModelId)) {
				cursor = cursor.completion.next;
			}
			if (cursor?.completion || this.ompSameAdmission(completed?.admission, context, options, acpModelId) || (duplicate && sameEpoch)) {
				throw new AntigravityAcpError("invalid_input", "ACP request was already processed by the preceding turn; refusing duplicate dispatch");
			}
			const rewind = options.ompNavigation?.claimRewind() ?? false;
			if (duplicate && !rewind) throw new AntigravityAcpError("invalid_input", "ACP request was already processed by the preceding turn; refusing duplicate dispatch");
			let binding: Binding;
			if (liveBinding) {
				this.assertActive();
				(liveBinding.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(liveBinding.session.sessionId, model.contextWindow);
				binding = liveBinding;
			} else {
				const mainRoute: SessionRoute = { kind: "main", routingId: options.sessionId ?? "" };
				binding = await this.getBinding(key, mainRoute, model, acpModelId, writer, context.tools,
					{ text: currentSystemInstructions(context), fingerprint: instructionFingerprint(context) }, options,
					reason => { coldRebuild ??= { reason }; }, options.oneOff === true ? undefined : { context, rewind });
			}
			// Reuse the proof only on the synchronous path that evaluated this
			// exact binding. A restore or snapshot requires a fresh evaluation.
			const resolvedEvaluation = liveBinding && target === liveBinding && evaluation
				? evaluation
				: this.ompEvaluateCommittedPrefix(binding, context);
			await this.runAdmittedMainTurn(binding, resolvedEvaluation, model, context, options, writer, epoch, acpModelId, queue, rewind, coldRebuild, rotationTried);
		} finally {
			release();
			if (this.queues.get(key) === queue) {
				this.queues.delete(key);
				this.queuedAdmissions.delete(key);
				this.ompCompletedAdmissions.delete(key);
			}
		}
	}

	private async runAdmittedMainTurn(
		binding: Binding, evaluation: PrefixRebaseEvaluation, model: AntigravityModel, context: Context,
		options: OmpStreamOptions, writer: PiEventWriter, epoch: number, acpModelId: string,
		admissionCompletion: Promise<void>, rewind: boolean,
		coldRebuild?: ColdRebuildAttribution,
		rotationTried?: ReadonlySet<string>,
	): Promise<void> {
		const { key, route } = binding;
		const persistent = Boolean(options.sessionId);
		const sessionKind = binding.oneOff ? "one-off" : "main";
		const tools = context.tools ?? [];
		const instructions = currentSystemInstructions(context);
		const setup = { text: instructions, fingerprint: instructionFingerprint(context) };
		const { prefix, prefixFingerprint } = evaluation;

		let ompDispatched = false;
		let ompInFlightPersisted = false;
		let beforeDispatch: SavedSessionRecord | undefined;
		let markerAttempted = false;
		const retainedEnd = context.messages.findLastIndex(message => message.role === "user");
		const restoredPlan = binding.ompRestoredPlan;
		let match = restoredPlan?.match;
		binding.ompRestoredPlan = undefined;
		let recovery: RecoveryObservation["route"] = binding.messageCount === 0 ? "cold" : binding.restored ? "resume" : "continue";
		binding.restored = false;
		binding.ompNavigation = options.ompNavigation;
		binding.ompArtifactsDir = options.ompArtifactsDir;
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
			let ompRetryResend = !rewind && binding.messageCount > 0 && context.messages.length === binding.messageCount &&
				prefixFingerprint === binding.historyFingerprint;
			let rebuild = binding.oneOff ? undefined : this.classifyMainRebuild(binding, context, tools, ompRetryResend, prefixFingerprint);
			let firstMismatch = evaluation.rebase.firstMismatch;
			const record = binding.ompRecord;
			const history = binding.ompHistory;
			let matches: readonly HistoryMatch[] = [];
			const strictPrefix = !!history?.boundaryId && retainedEnd > binding.messageCount + 1 &&
				context.messages[binding.messageCount]?.role === "assistant" &&
				context.messages.findLastIndex((message, i) => i < retainedEnd && message.role === "user") > binding.messageCount;
			const inspect = record?.ompDirectory && !ompRetryResend && retainedEnd > 0 &&
				!binding.needsReconstruction && !binding.ompCompactionInvalidated && !binding.ompInvalidated &&
				(rebuild || rewind || match?.kind === "anchor" || strictPrefix ||
					(history?.boundaryId && retainedEnd === binding.messageCount + 1 &&
						(record.ompDirectory.parked.length > 0 || readBoundaryId(context.messages[binding.messageCount]!) !== history.boundaryId)));
			let mustSwitch = false;
			if (inspect) {
				matches = (restoredPlan?.remaining ?? this.ompMatches(record, context, setup, options.ompNavigation))
					.filter(item => branchAt(record, item.acpSessionId)?.checkpoint.ompCheckpointVersion === checkpointVersion(binding));
				const current = matches.find(m => m.kind === "head" && m.acpSessionId === binding.session.sessionId);
				if (current) match = current;
				else if (history?.boundaryId || rewind || match?.kind === "anchor") {
					mustSwitch = true;
					// A replaceable policy cannot explain a rejected history boundary.
					if (!rebuild || (rebuild === "instructions-changed" && binding.ompReplaceableSystemPrompt)) {
						rebuild = this.classifyHistoryBoundary(binding, context, ompRetryResend, false);
					}
				}
			}
			if (rewind && binding.messageCount > 0 && retainedEnd <= binding.messageCount) rebuild = "history-shortened";
			// Replacing instructions can repair policy drift, never a rejected
			// branch identity or an incomplete history.
			const policyEdit = !mustSwitch && rebuild === "instructions-changed";
			if (!binding.oneOff && (rebuild === undefined || policyEdit)) this.ompSyncTools(binding, tools);
			// Only consume the completions covered by this plan. More can arrive
			// during resume, model selection or the in-flight checkpoint write.
			let compactionRevAtPlan = binding.ompCompactionCompletedRev;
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
				const loaded = binding.session.sessionId;
				const canAttach = canResumeSession || !!binding.initialize.agentCapabilities?.loadSession;
				const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
				const shared = routed.process;
				if (compactionPending) forkFallback = "compaction-pending";
				else if (shared.shared && routed.hasCleanupRegistry?.() && (!routed.protectSupersededSharedSession ||
					!("upstreamPid" in shared) || typeof shared.upstreamPid !== "number" ||
					!Number.isSafeInteger(shared.upstreamPid) || shared.upstreamPid <= 1)) forkFallback = "unsupported";
				if (forkFallback) matches = [];
				const open = binding.delivery.open().length;
				if (open && open !== binding.delivery.settledOpen().length) {
					throw new AntigravityAcpError("protocol", "Cannot switch ACP sessions while a tool delivery is unresolved");
				}
				if (open && binding.ompRecord) {
					this.retainDelivery(binding);
					if (!(await this.persistBinding(binding)).retained) throw new AntigravityAcpError("protocol", "Cannot park uncommitted tool deliveries");
				}
				while (matches.length) {
					const plan = planRecovery(matches, retainedEnd, loaded, canAttach);
					if (plan.kind === "continue" || plan.kind === "cold") break;
					const selected = plan.match;
					forkAttempted = true;
					const outcome = await this.ompSwitchBranch(binding, selected, model, context, tools, setup, options.signal, epoch);
					if (outcome.kind === "adopted") {
						rebuild = undefined;
						previousPrefix = undefined;
						slotMutatedBeforeDispatch = true;
						forkStart = outcome.unseenStart;
						compactionRevAtPlan = binding.ompCompactionCompletedRev;
						recovery = plan.kind;
						match = selected;
						ompRetryResend = false;
						break;
					}
					forkAttempted = false;
					forkFallback = outcome.reason;
					if (outcome.reason === "unsupported") break;
					matches = matches.filter(item => item !== selected &&
						(!(outcome.excludeSource || outcome.reason === "compaction-pending") || item.acpSessionId !== selected.acpSessionId));
					binding.ompRecoveryFallback = outcome.reason === "rpc-failed" ? "anchor-rejected" : outcome.reason;
				}
				if (rebuild && !forkFallback && binding.ompCancelledCheckpoint) {
					if (rebuild === "instructions-changed" && !binding.ompReplaceableSystemPrompt) forkFallback = "policy-incompatible";
					else if (!history?.anchors.length) forkFallback = "no-checkpoint";
					else forkFallback = rebuild === "assistant-mismatch" ? "assistant-mismatch" : "prefix-mismatch";
				}
			}
			if (rebuild) {
				if (rebuild === "prefix-mismatch" && !firstMismatch && binding.ompPrunedCheckpoint) {
					const proof = matchPrunedHistoryCheckpoint(binding.ompPrunedCheckpoint, prefix,
						message => this.ompMessageFingerprint(message), { allowSystemDelta: true, assistantProof: assistantRewriteProof });
					if (proof.kind === "mismatch") firstMismatch = proof.firstMismatch;
				}
				this.recordMainRebuild(binding, rebuild, context.messages.length, firstMismatch, forkFallback);
				coldRebuild ??= { reason: rebuild, forkFallback };
				recovery = "cold";
				match = undefined;
				if (verifiedDeliveryPrefix !== undefined) this.retainDelivery(binding, verifiedDeliveryPrefix);
				previousPrefix = undefined;
				verifiedDeliveryPrefix = undefined;
				slotMutatedBeforeDispatch = false;
				ompRetryResend = false;
				const fallback = forkFallback ?? binding.ompRecoveryFallback;
				await this.dropBinding(key, binding, !binding.ompRecord?.ompDirectory);
				binding = await this.getBinding(key, route, model, acpModelId, writer, tools, setup, options, undefined, { context, rewind, cold: true });
				binding.ompRecoveryFallback = fallback;
				binding.ompAdmissionCompletion = admissionCompletion;
			}
			const observer = persistent ? options.ompSessionContinuity : undefined;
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
			const verifiedHead = match?.kind === "head" && match.acpSessionId === binding.session.sessionId &&
				match.generation === binding.ompHistory?.generation && match.boundary.messageCount === binding.pendingContextCount;
			const deliveryDecision = this.ompDeliveryDecision(binding, context, unseenStart,
				verifiedDeliveryPrefix !== undefined || verifiedHead || (!rebuild &&
					binding.pendingContextCount === binding.messageCount && prefix.length === binding.messageCount &&
					(evaluation.systemDeltaAccepted || evaluation.rebase.matched ||
						(binding.ompRestoredInstructionDelta && prefixFingerprint === binding.historyFingerprint))));
			deliveryBatch = deliveryDecision?.batch;
			deliveryOwner = binding;
			if (options.signal?.aborted) throw abortError();
			const parts = adaptPromptToCapabilities(
				buildPromptParts(context, fresh, unseenStart, {
					contextWindow: model.contextWindow, maxTokens: model.maxTokens, policy: model.ompContextPolicy,
					sessionRouting: sessionAppend, sessionGuidance, reapplyInstructions,
					promptKind: binding.oneOff && !bridgeConfigured ? "one-off-text" : sessionKind, deliveryBlocks: deliveryBatch?.blocks,
					coldRebuild,
					media: mediaSupport(model.id, binding.initialize.agentCapabilities?.promptCapabilities),
					artifactsDir: binding.ompArtifactsDir,
					historyReplay: unseenStart < retainedEnd && (recovery === "fork" || strictPrefix || (fresh &&
						binding.ompRecord?.ompDirectory?.parked.some(b => b.ompPendingDeliveries?.length)))
						? { start: unseenStart, end: retainedEnd } : undefined,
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
			const forkTurn: PendingForkTurn | undefined = persistent ? {
				messageId: undefined, finalOutput: "none", anchorInvalidated: false, sawMutedOrHiddenActivity: false, explicitAbort: false,
			} : undefined;
			binding.ompPendingForkTurn = forkTurn;
			this.assertNavigation(options.ompNavigation);
			beforeDispatch = binding.ompRecord;
			binding.ompInFlight = true;
			markerAttempted = true;
			const marker = await this.persistBinding(binding);
			if (this.requiresDirectory(binding) && !marker.retained) throw new AntigravityAcpError("protocol", "ACP in-flight checkpoint was not retained");
			ompInFlightPersisted = marker.retained;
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

			this.assertNavigation(options.ompNavigation);
			if (forkStart !== undefined && (forkTurn?.anchorInvalidated || binding.ompCompactionCompletedRev !== compactionRevAtPlan)) {
				throw new AntigravityAcpError("protocol", "ACP history changed before prompt dispatch");
			}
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
			if (!binding.oneOff) {
				binding.pendingContextCount = context.messages.length;
				binding.pendingContextFingerprint = this.ompMessagesFingerprint(context.messages);
				binding.pendingConversationFingerprint = this.ompMessagesFingerprint(context.messages.filter(message => message.role !== 'system'));
				this.ompCaptureHistory(binding, context.messages, true);
				binding.ompAdmission = {
					routingId: route.routingId, navigationEpoch: options.ompNavigation?.epoch ?? 0, modelId: acpModelId,
					messageCount: binding.pendingContextCount, historyFingerprint: binding.pendingContextFingerprint,
					ompConversationFingerprint: binding.pendingConversationFingerprint, instructionsFingerprint: setup.fingerprint,
					ompPrunedCheckpoint: binding.ompPendingPrunedCheckpoint, ompImageCheckpoint: binding.ompPendingImageCheckpoint,
					expectedAssistantFingerprint: undefined, needsReconstruction: false, ompInvalidated: false,
				};
				binding.relay.beginTurn();
			}
			binding.ompExecuting = true;
			binding.turnCompletion = admissionCompletion;
			if (persistent && this.recordRecovery) {
				let replayedMessages = 0;
				for (let i = unseenStart; i < retainedEnd; i++) if (context.messages[i]!.role !== "system") replayedMessages++;
				this.recordRecovery({
					route: recovery, matchedBy: match?.matchedBy, replayedMessages,
					historySeedSteps: parts.historySeedSteps ?? 0, fallback: binding.ompRecoveryFallback ?? coldRebuild?.forkFallback ??
						(coldRebuild && !rebuild ? coldRebuild.reason as ColdStartReason : undefined),
				});
			}
			binding.ompRecoveryFallback = undefined;
			if (options.signal) {
				const turnSignal = options.signal;
				const promptBinding = binding;
				onTurnAbort = () => {
					if (promptBinding.oneOff) {
						// Hidden input steps suppress binding.writer, not the request's terminal.
						cancelOneOff(promptBinding, writer);
					} else if (steerMode() === 'queue' && isSteerAbort(turnSignal) && !promptBinding.ompSeeding) {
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

			const promptSignal = binding.oneOff?.signal ?? options.signal;
			const ompSeedUsage = parts.seedSteps?.length
				? await this.runSeedSteps(binding, parts.seedSteps, "main", writer.failureContext, promptSignal)
				: undefined;
			// The first tool batch can finish the request before prompt() returns.
			// Carry billable steps forward, but not their stale context occupancy.
			if (binding.oneOff && ompSeedUsage) writer.message.usage = mergeUsage(writer.message.usage, ompSeedUsage);
			const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
			const request = { sessionId: binding.session.sessionId, prompt: parts.prompt };
			this.assertNavigation(options.ompNavigation);
			this.startUsageBoundary(binding);
			const response = routed.promptWithMinUsageRev
				? await routed.promptWithMinUsageRev(request, promptSignal, () => binding.boundaryUsageRev, forkTurn)
				: await binding.connection.prompt(request, promptSignal);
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
			if (binding.oneOff) return finishPrompt(activeWriter, response.stopReason);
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
              binding.ompExpectedAssistantNormalized = visibleAssistantFingerprint(activeWriter.message.content);
              binding.ompExpectedAssistantHasOutput = activeWriter.message.content.some(block => block.type !== 'text' || block.text.length > 0);
            }
            binding.ompInFlight = false;
			binding.ompCancelledCheckpoint = false;
			binding.ompCancelledHadOutput = false;
			const { persisted, retained } = await this.persistCompletedTurn(binding, model.id, response.stopReason, usage);
			if (persisted && persistent && epoch === this.bindingEpoch && !binding.ompInvalidated && !binding.needsReconstruction &&
				response.stopReason !== "refusal" &&
				binding.messageCount > 0 && binding.expectedAssistantFingerprint) {
				const tail = this.queuedAdmissions.get(key);
				if (tail && binding.ompAdmission) {
					tail.completion = { identity: binding.ompAdmission, next: {} };
					this.queuedAdmissions.set(key, tail.completion.next);
				}
				this.ompCompletedAdmissions.set(key, {
					admission: binding.ompAdmission,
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
				response.stopReason === "end_turn") {
				await binding.connection.confirmReplacement?.(key, binding.session.sessionId);
			}
			// Ephemeral sessions have no resume path. Retire them before the
			// terminal event so callers observe cleanup as soon as the stream ends.
			if (!persistent) await this.dropBinding(key, binding);
			finishPrompt(activeWriter, response.stopReason);
		} catch (error) {
			// Cancellation after toolUse is teardown, not a failed conversation
			// to checkpoint, replay on another account or send back to OMP.
			if (binding.oneOff?.signal.aborted) {
				if (!writer.finished) writer.fail(abortError(), true);
				return;
			}
			// A failed pre-dispatch attempt did not supersede the last clean checkpoint.
			// Keep the live binding from hiding the accepted prefix from queued waiters.
			if (previousPrefix) Object.assign(binding, previousPrefix);
			const replayWriter = binding.writer ?? writer;
			const authReplay = ompDispatched && !binding.ompInvalidated && !binding.abortRequested && !isAbort(error) &&
				replayWriter === writer && replayWriter.message.content.length === 0 &&
				(isQuotaFailure(error) ? this.hasRotationCandidate(options, rotationTried) : (!this.authReplayedWriters.has(writer) && isProcessReplayFailure(error)));
			if (isQuotaFailure(error)) this.noteQuotaExhausted(options);
			if (!authReplay) binding.writer?.fail(error, isAbort(error));
			if (!ompDispatched) {
				if (!ompInFlightPersisted) binding.ompInFlight = false;
				if (markerAttempted && beforeDispatch?.ompDirectory && !binding.ompInvalidated) {
					await this.ompUndoMarker(binding, beforeDispatch);
				}
				const discardMarkerOwner = markerAttempted && beforeDispatch?.ompDirectory &&
					(binding.ompRecord !== beforeDispatch || binding.ompInvalidated || ompInFlightPersisted || isAbort(error));
				if (forkAttempted || discardMarkerOwner || (slotMutatedBeforeDispatch && !ompInFlightPersisted && !binding.ompInvalidated)) {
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
					binding.ompCompletedModelId = binding.modelId;
					binding.messageCount = binding.pendingContextCount;
					binding.historyFingerprint = binding.pendingContextFingerprint;
					binding.ompConversationFingerprint = binding.pendingConversationFingerprint;
					binding.ompPrunedCheckpoint = binding.ompPendingPrunedCheckpoint;
					binding.ompImageCheckpoint = binding.ompPendingImageCheckpoint;
					binding.expectedAssistantFingerprint = this.ompMessageFingerprint((binding.writer ?? writer).message);
					binding.ompExpectedAssistantNormalized = visibleAssistantFingerprint((binding.writer ?? writer).message.content);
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
				if (!isQuotaFailure(error)) this.authReplayedWriters.add(writer);
				throw new AcpAuthReplay(error);
			} else if (ompDispatched && !binding.ompInvalidated) {
				// The prompt may have reached the server before a quota refusal.
				// Never keep the pre-dispatch checkpoint as a resumable boundary:
				// doing so can replay context the server already absorbed.
				this.retainDelivery(binding); await this.invalidateBinding(binding);
			}
			throw error;
		} finally {
			if (onTurnAbort) options.signal?.removeEventListener("abort", onTurnAbort);
			binding.ompExecuting = false;
			if (ompDispatched && !binding.oneOff) binding.relay.endTurn();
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
			binding.ompNavigation = undefined;
			binding.ompAdmission = undefined;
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
		rotationTried?: ReadonlySet<string>,
	): Promise<void> {
		this.assertActive();
		const epoch = this.bindingEpoch;
		const key = shadowBindingKey(route.parentRoutingId);
		if (this.activeShadowKeys.has(key)) {
			throw new AntigravityAcpError("invalid_input", "ACP side request is already in progress for this conversation");
		}
		this.activeShadowKeys.add(key);
		try {
		if (this.ensureAgent) await ensureAntigravityAcpReady();
		await this.modeChanges;
		this.assertEpoch(epoch);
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
			const imageCount = contextImageCount(context.messages);
			if (!sameFingerprints(saved, evicted) && Number.isSafeInteger(imageCount) &&
				matchesImageHistoryCheckpoint(binding.ompImageCheckpoint,
					context.messages.slice(0, shadow.absorbed) as unknown as readonly SideMessage[], shadowMessageFingerprint,
					{ requireMarker: imageCount > OMP_PROVIDER_IMAGE_BUDGET, acceptUnchanged: true })) {
				binding.shadow = { ...shadow, fingerprints: [...evicted, ...shadow.fingerprints.slice(shadow.absorbed)] };
			}
		}
		const plan: ShadowPlan = binding.modelId !== acpModelId
			? { kind: "rebuild", reason: "model-or-mode-change" }
			: binding.instructionsFingerprint !== undefined && binding.instructionsFingerprint !== instructionsFingerprint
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
			(_message, index) => layout.fingerprints[index]!, { assistantProof: assistantRewriteProof });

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
				media: mediaSupport(model.id, binding.initialize.agentCapabilities?.promptCapabilities),
				artifactsDir: options.ompArtifactsDir ?? binding.ompArtifactsDir,
			}, plan.kind === "retry"),
			binding.initialize,
		);
		const parts = { ...planned, estimatedContextTokens };

		let completeTurn: (() => void) | undefined;
		let deferredFailure: { writer: PiEventWriter | undefined; error: unknown; aborted: boolean } | undefined;
		binding.writer = writer;
		binding.relay.beginTurn();
		binding.ompExecuting = true;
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
			if (response.stopReason === "refusal") throw new AcpFailure("refusal", "Antigravity refused the request");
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
			finishPrompt(activeWriter, response.stopReason);
		} catch (error) {
			if (binding.ompTerminalStopReason === undefined) binding.ompCompactionAppliedRev = previousCompactionRev;
			binding.ompInFlight = false;
			const replayWriter = binding.writer ?? writer;
			const authReplay = !binding.ompInvalidated && !binding.abortRequested && !isAbort(error) &&
				replayWriter === writer && replayWriter.message.content.length === 0 &&
				(isQuotaFailure(error) ? this.hasRotationCandidate(options, rotationTried) : (!this.authReplayedWriters.has(writer) && isProcessReplayFailure(error)));
			if (isQuotaFailure(error)) this.noteQuotaExhausted(options);
			if (!authReplay) {
				deferredFailure = { writer: binding.writer, error, aborted: isAbort(error) };
				binding.writer = undefined;
			}
			if (authReplay) {
				// A side turn has no checkpoint worth keeping: drop the expired
				// binding and let the replay reseed on a fresh process. Detach the
				// writer first so late chunks cannot reach the reused writer.
				binding.writer = undefined;
				await this.invalidateBinding(binding).catch(() => undefined);
				if (!isQuotaFailure(error)) this.authReplayedWriters.add(writer);
				throw new AcpAuthReplay(error);
			}
			binding.shadow = {
				kind: "uncertain",
				reason: isAbort(error) || binding.abortRequested ? "cancelled" : "failed",
			};
			await this.invalidateBinding(binding).catch(() => undefined);
			throw error;
		} finally {
			completeTurn?.();
			binding.ompExecuting = false;
			binding.relay.endTurn();
			binding.turnCompletion = undefined;
			binding.ompFallbackContextTokens = undefined;
			binding.abortRequested = false;
			binding.writer = undefined;
			binding.ompSeeding = false;
			binding.ompSeedGuard = undefined;
			cancelPiTools(binding, "Side turns do not execute tools");
			if (deferredFailure) deferredFailure.writer?.fail(deferredFailure.error, deferredFailure.aborted);
		}
		} finally {
			this.activeShadowKeys.delete(key);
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
				this.assertNavigation(binding.ompNavigation);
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
			let pending: Promise<PromptResponse> | undefined;
			try {
				response = await guard.run(seedSignal => {
					pending = binding.connection.prompt({ sessionId, prompt }, seedSignal);
					return pending;
				});
			} catch (error) {
				// The guard rejects as soon as it cancels a step. Let the transport
				// finish session/cancel or enforce its deadline before dropping it.
				if (binding.oneOff) await pending?.catch(() => undefined);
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

	private async awaitContinuation(binding: Binding, writer: PiEventWriter, signal?: AbortSignal): Promise<void> {
		const completion = binding.turnCompletion;
		if (!completion || writer.finished) return;
		if (!signal) {
			const yieldSignal = Promise.withResolvers<void>();
			binding.ompYieldFinish = yieldSignal.resolve;
			try {
				await Promise.race([completion, yieldSignal.promise]);
			} finally {
				if (binding.ompYieldFinish === yieldSignal.resolve) binding.ompYieldFinish = undefined;
			}
			return;
		}
		const yieldSignal = Promise.withResolvers<void>();
		binding.ompYieldFinish = yieldSignal.resolve;
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const abort = () => {
			if (binding.turnCompletion !== completion || binding.writer !== writer || writer.finished || binding.abortRequested) return;
			if (steerMode() === "queue" && isSteerAbort(signal) && !binding.ompSeeding && !binding.permission && binding.pendingTools.size === 0) {
				binding.connection.muteSteerChunks?.(binding.session.sessionId);
				return;
			}
			abortTurn(binding);
			void binding.connection.cancel(binding.session.sessionId).catch(() => undefined);
			killTimer = setTimeout(() => {
				if (binding.turnCompletion === completion) void binding.connection.close();
			}, 1_500);
			killTimer.unref?.();
		};
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
		try {
			await Promise.race([completion, yieldSignal.promise]);
		} finally {
			signal.removeEventListener("abort", abort);
			if (killTimer) clearTimeout(killTimer);
			if (binding.ompYieldFinish === yieldSignal.resolve) binding.ompYieldFinish = undefined;
		}
	}

	private findContinuationKey(context: Context): string | undefined {
		for (const binding of this.resolvedBindings) {
			// Only ordinary main turns park tools or permissions for continuation.
			if (binding.oneOff || binding.route.kind === "shadow") continue;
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

	private async ompCreateTools(
		initialize: InitializeResponse, tools: NonNullable<Context["tools"]>, owner: () => Binding | undefined, oneOff = false,
	) {
		const omittedTools = initialize.agentCapabilities?.mcpCapabilities?.http === true
			? planToolProjection(tools)
			: tools.filter(tool => tool.name !== PERMISSION_TOOL_NAME).map(tool => ({ name: tool.name, reason: "Agent did not advertise MCP over HTTP" }));
		const config = this.ompRelayConfig();
		const relay = new ToolRelay(config);
		const delivery = new RelayDelivery(relay);
		const collision = !oneOff && this.ompRelayCollision(tools, config);
		if (collision) throw new AntigravityAcpError("invalid_input", `Tool ${collision} collides with the relay control tool ${TOOL_RELAY_CONTROL_NAME}; rename it or disable OMP_ACP_TOOL_RELAY_MS`);
		const mcpServers: McpServer[] = [];
		let bridge: PiMcpBridge | undefined;
		let relayBridge: PiMcpBridge | undefined;
		const active = () => {
			const binding = owner();
			return binding?.ompExecuting && !binding.ompInvalidated && binding.relay === relay ? binding : undefined;
		};
		try {
			if (tools.length && initialize.agentCapabilities?.mcpCapabilities?.http === true) {
				bridge = new PiMcpBridge({ tools, onCall: async invocation => {
					const binding = active();
					if (!binding || oneOff) {
						const result = await this.requestPiTool(binding, invocation);
						return this.deliverToolMedia(binding, invocation.id, invocation.name, result);
					}
					const result = await relay.call(invocation, () => this.requestPiTool(active(), invocation));
					delivery.observe(invocation, relayNoticeCallId(result));
					return this.deliverToolMedia(binding, invocation.id, invocation.name, result);
				} });
				const server = await bridge.start();
				if (server) mcpServers.push(server);
				if (config.enabled && !oneOff) {
					relayBridge = new PiMcpBridge({ tools: [relayControlTool], onCall: async invocation => {
						const binding = active();
						const callId = invocation.arguments.call_id;
						if (!binding || typeof callId !== "string" || !callId) {
							return { content: [{ type: "text", text: "No active relay call" }], isError: true };
						}
						const result = await relay.await(callId);
						const originalName = delivery.toolName(callId) ?? invocation.name;
						delivery.consume(callId, result);
						return this.deliverToolMedia(binding, callId, originalName, result);
					} });
					const control = await relayBridge.start();
					if (control) mcpServers.push({ ...control, name: "pi-relay" });
				}
			}
			return { bridge, relayBridge, mcpServers, relay, delivery, omittedTools,
				relayFingerprint: config.fingerprint, toolFingerprint: this.ompToolsFingerprint(tools) };
		} catch (error) {
			await Promise.allSettled([bridge?.close(), relayBridge?.close()]);
			throw error;
		}
	}

	private async ompResumeBranch(
		connection: AntigravityAcpConnection, initialize: InitializeResponse, id: string, cwd: string,
		servers: McpServer[], signal: AbortSignal | undefined, temporary = false,
	): Promise<{ session: AcpNewSessionResponse; loaded: boolean } | undefined> {
		for (const method of ["resumeSession", "loadSession"] as const) {
			if (method === "resumeSession" ? !supportsResumeCapability(initialize) : !initialize.agentCapabilities?.loadSession) continue;
			try {
				const response = await connection[method](id, cwd, servers, signal, undefined, !temporary);
				if ("sessionId" in response && response.sessionId !== id) {
					throw new AntigravityAcpError("protocol", "Unexpected ACP session identity during restore");
				}
				return { session: { ...response, sessionId: id }, loaded: method === "loadSession" };
			} catch (error) {
				const failure = classifyRecoveryFailure(error);
				if (signal?.aborted || !isConnectionUsable(connection) || failure === "uncertain") throw error;
				if (failure !== "unsupported") return undefined;
			}
		}
		return undefined;
	}

	private async ompReadDirectory(id: string): Promise<SavedSessionRecord | undefined> {
		if (typeof this.sessionStore?.readDirectory !== "function") return this.sessionStore?.get(id);
		return this.sessionStore.readDirectory(id);
	}

	private ompMatches(
		record: SavedSessionRecord, context: Context, setup: BindingInstructions, navigation?: NavigationEvidence,
	): readonly HistoryMatch[] {
		const end = context.messages.findLastIndex(m => m.role === "user");
		if (!record.ompDirectory || record.cwd !== process.cwd() || end <= 0) return [];
		return matchHistory(record, context, end, setup.fingerprint, navigation?.identity).filter(match => {
			const source = branchAt(record, match.acpSessionId);
			return source && !source.checkpoint.ompInFlight && !source.history.unavailable &&
				(source.checkpoint.ompCheckpointVersion === 2 || match.boundary.instructionsFingerprint === setup.fingerprint);
		});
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
		request?: { context: Context; rewind: boolean; cold?: boolean },
	): Promise<Binding> {
		this.assertActive();
		const existing = this.bindings.get(key);
		if (existing) {
            const value = await existing;
            if (value.accountId !== options.accountId) {
              await this.invalidateBinding(value);
              return this.getBinding(key, route, model, acpModelId, writer, tools, instructions, options, onColdStart, request);
            }
            (value.connection as AntigravityAcpConnection & OmpRoutedConnection).setOmpContextWindow?.(value.session.sessionId, model.contextWindow);
            if (!value.ompInvalidated) return value;
            await value.ompDropPromise;
            if (this.bindings.get(key) === existing) this.bindings.delete(key);
            return this.getBinding(key, route, model, acpModelId, writer, tools, instructions, options, onColdStart, request);
          }
		const created = this.createBinding(key, route, model, acpModelId, writer, tools ?? [], instructions, options, onColdStart, request).catch((error) => {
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
		{ apiKey, signal, oneOff, ompSessionContinuity, ompNavigation, ompArtifactsDir, accountId: requestedAccountId }: OmpStreamOptions,
		onColdStart?: (reason: ColdStartReason) => void,
		request?: { context: Context; rewind: boolean; cold?: boolean },
	): Promise<Binding> {
		const cwd = process.cwd();
		let binding: Binding | undefined;
		let bridge: PiMcpBridge | undefined;
		let relayBridge: PiMcpBridge | undefined;
		if (oneOff === true && signal?.aborted) throw abortError();
		const piSessionId = key.startsWith("sid:") ? key.slice(4) : undefined;
		let session: AcpNewSessionResponse | undefined;
		let restored = false;
		let published = false;
		const compacted = new Set<string>();
		const epoch = this.bindingEpoch;
		let leaseLost = false;
		let releaseLease: (() => Promise<void>) | undefined;
		const connection = this.createConnection({
			cwd,
			accountGeminiHome: this.accountGeminiHomeFor(requestedAccountId),
			sharedDaemonCredential: sharedDaemonCredentialFingerprint(apiKey),
			handlers: {
				onUpdate: notification => {
					if (!binding && notification.update.sessionUpdate === "compaction_update" && notification.update.status === "completed") {
						compacted.add(notification.sessionId);
					}
					this.consumeUpdate(binding, notification);
				},
				onActivity: id => { if (binding && binding.session.sessionId === id) binding.ompSeedGuard?.noteActivity(); },
				onHiddenToolAttempt: id => { if (binding && binding.session.sessionId === id) binding.ompSeedGuard?.rejectTool(); },
				onPermission: (request) => this.requestPermission(binding, request),
            },
          }, requestedAccountId);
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
                    let waitTimer: ReturnType<typeof setTimeout> | undefined;
                    try {
                      await Promise.race([
                        connection.process.exited,
                        new Promise<void>((resolve) => {
                          waitTimer = setTimeout(resolve, 2000);
                          waitTimer.unref?.();
                        }),
                      ]).catch(() => {});
                    } finally {
                      if (waitTimer) clearTimeout(waitTimer);
                    }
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
			routed.setOmpSessionKind?.(oneOff === true ? "one-off" : route.kind === "shadow" ? "ephemeral" : "main");
			await authenticateForCredential(connection, initialize, apiKey, signal);
			this.assertEpoch(epoch);
			const toolState = await this.ompCreateTools(initialize, tools, () => binding, oneOff === true);
			({ bridge, relayBridge } = toolState);
			const { mcpServers } = toolState;
			routed.setOmpProjectedToolNames?.(bridge?.projectedToolNames ?? []);
			const supportsHotReplace = route.kind === "main" && Boolean(piSessionId) &&
				supportsReplaceableSystemPrompt(initialize) &&
				typeof routed.setOmpDeferSystemPromptToResume === "function";
			let replaceableSystemPrompt = false;
			const record = piSessionId ? await this.ompReadDirectory(piSessionId) : undefined;
			const assertRestoreUnchanged = () => {
				for (const id of compacted) {
					if (record && (record.acpSessionId === id || branchAt(record, id))) {
						throw new AntigravityAcpError("protocol", "ACP history changed during restore; retry the request");
					}
				}
			};
			let saved = record;
			const coldReason: ColdStartReason = !saved ? "no-saved-session"
				: saved.ompInFlight === true ? "in-flight-checkpoint"
				: saved.ompCheckpointVersion !== (supportsHotReplace ? 2 : 1) ? "checkpoint-version-mismatch"
				: saved.cwd !== cwd ? "cwd-changed" : "restore-failed";
			let history = record?.ompDirectory?.active;
			let selected: HistoryMatch | undefined;
			let deliveries: readonly DeliveryEntry[] | undefined;
			if (request?.cold || history?.unavailable || saved?.ompInFlight !== false ||
				saved.ompCheckpointVersion !== (supportsHotReplace ? 2 : 1) || saved.cwd !== cwd) saved = undefined;
			let remaining: readonly HistoryMatch[] = [];
			const end = request?.context.messages.findLastIndex(m => m.role === "user") ?? -1;
			const canAttach = supportsResumeCapability(initialize) || !!initialize.agentCapabilities?.loadSession;
			if (record?.ompDirectory && request && !request.cold && record.cwd === cwd) {
				const { context, rewind } = request;
				const retry = !rewind && saved && saved.messageCount === context.messages.length &&
					this.ompMessagesFingerprint(context.messages) === saved.historyFingerprint;
				if (!retry) {
					remaining = this.ompMatches(record, context, instructions, ompNavigation)
						.filter(item => branchAt(record, item.acpSessionId)?.checkpoint.ompCheckpointVersion === (supportsHotReplace ? 2 : 1));
					if (rewind || (history?.boundaryId && !saved?.ompPendingDeliveries && end === context.messages.length - 1)) saved = undefined;
				}
			}
			// A definite refusal rules out attaching this source, not its siblings.
			// Carry the filtered matches into admission so a failed source isn't retried.
			while (saved || remaining.length) {
				const plan = planRecovery(remaining, end, undefined, canAttach);
				if (record && plan.kind !== "cold") {
					selected = plan.match;
					const source = branchAt(record, selected.acpSessionId)!;
					saved = { ...source.checkpoint, cwd, piSessionId: record.piSessionId };
					history = source.history;
				}
				if (!saved) break;
				const temporary = selected?.kind === "anchor";
				if (!temporary && request && history) {
					const restoreMedia = mediaSupport(model.id, initialize.agentCapabilities?.promptCapabilities);
					deliveries = this.retainedDelivery.restore(key, saved, history.generation, request.context, (item) => toMcpToolResult(item, restoreMedia, ompArtifactsDir));
					if (!deliveries) throw new AntigravityAcpError("protocol", "Cannot verify the pending tool delivery for this ACP session");
				}
				const id = saved.acpSessionId;
				const attached = await this.ompResumeBranch(connection, initialize, id, cwd, temporary ? [] : mcpServers, signal, temporary);
				assertRestoreUnchanged();
				if (attached && selected && !temporary && (!supportsMode(attached.session, this.permissionMode) ||
					(attached.loaded && saved.ompInstructionsFingerprint !== instructions.fingerprint))) {
					await this.ompUnload(connection, id);
				} else if (attached) {
					session = attached.session;
					restored = true;
					replaceableSystemPrompt = !attached.loaded && supportsHotReplace && routed.toolRouting?.channel === "system-append";
					break;
				}
				if (!selected) break;
				remaining = remaining.filter(item => item.acpSessionId !== id);
				saved = undefined;
				selected = undefined;
				deliveries = undefined;
			}
			if (!session) {
				if (record && !record.ompDirectory && piSessionId) {
					await connection.retireForReplacement?.(key, record.acpSessionId);
					await this.ompRemoveSaved(piSessionId, record.acpSessionId);
				}
				selected = undefined;
				history = undefined;
				deliveries = undefined;
				onColdStart?.(coldReason);
				const createFresh = async () => {
					const created = await connection.newSession(cwd, signal, mcpServers);
					if (record && (record.acpSessionId === created.sessionId || branchAt(record, created.sessionId))) {
						throw new AntigravityAcpError("protocol", "Conflicting ACP new-session identity");
					}
					return created;
				};
				if (supportsHotReplace) {
					routed.setOmpDeferSystemPromptToResume?.(true);
					let created: AcpNewSessionResponse;
					try {
						created = await createFresh();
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
						session = await createFresh();
					}
				} else {
					session = await createFresh();
				}
			}
			this.assertEpoch(epoch);
			const mode = this.permissionMode;
			if (!supportsMode(session, mode)) {
				if (!restored) await connection.discardSession?.(session.sessionId);
				throw new AntigravityAcpError("protocol", `Antigravity ${restored ? "restored" : "new"} session did not advertise permission mode '${mode}'; refusing to prompt`);
			}
			if (sessionModes(session)?.currentModeId !== mode) await connection.setMode(session.sessionId, mode, signal);
			if (sessionModes(connection.getSessionState(session.sessionId))?.currentModeId !== mode) {
				throw new AntigravityAcpError("protocol", "Antigravity did not confirm the requested permission mode");
			}
			const currentModel = sessionModels(session)?.currentModelId;
			if (currentModel !== acpModelId) await connection.setModel(session.sessionId, acpModelId, signal);
			// No await between this check and transferring notifications to binding.
			assertRestoreUnchanged();
			this.assertEpoch(epoch);
			if (mode !== this.permissionMode) throw new AntigravityAcpError("protocol", "Permission mode changed during session setup; retry the turn");
			const createdBinding: Binding = {
            ompInFlight: false, ompInvalidated: false,
            ompReleaseLease: releaseLease,
            ompExpectedAssistantHasOutput: restored && (saved?.ompExpectedAssistantHasOutput === true ||
              (saved?.ompExpectedAssistantHasOutput === undefined && Boolean(saved?.expectedAssistantFingerprint))),
				...toolState,
				ompNavigation, ompRecord: record, ompHistory: history,
				ompRestoredPlan: selected && { match: selected, remaining },
				ompPrunedCheckpoint: history?.pruned, ompImageCheckpoint: history?.images,
            pendingConversationFingerprint: this.ompMessagesFingerprint([]),
				key,
				route,
				oneOff: oneOff === true ? new AbortController() : undefined,
				accountId: requestedAccountId,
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
				serverManagedObserver: piSessionId ? ompSessionContinuity : undefined,
				needsReconstruction: false,
				modelId: acpModelId,
				messageCount: restored && saved ? saved.messageCount : 0,
				ompCancelledCheckpoint: restored && saved?.ompCancelledCheckpoint === true,
				ompCancelledHadOutput: restored && saved?.ompCancelledHadOutput === true,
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
				turnCompletion: undefined,
				abortRequested: false,
				piSessionId,
				restored,
			};
			binding = createdBinding;
			if (request && !selected) deliveries = this.retainedDelivery.takeRetry(key, request.context, m => this.ompMessagesFingerprint(m)) ?? deliveries;
			if (deliveries?.length) {
				createdBinding.delivery.adopt(deliveries);
				createdBinding.pendingContextCount = createdBinding.messageCount;
				createdBinding.pendingContextFingerprint = createdBinding.historyFingerprint;
			}
			routed.setOmpContextWindow?.(session.sessionId, model.contextWindow);
			this.assertEpoch(epoch);
			this.assertNavigation(ompNavigation);
			if (leaseLost) throw new AntigravityAcpError("protocol", "ACP session ownership was lost during initialization");
			if (!restored || session.sessionId !== record?.acpSessionId) this.clearServerManagedContext(createdBinding);
			if (selected?.kind !== "anchor" && (!restored || record?.acpSessionId !== session.sessionId ||
				(!createdBinding.ompRestoredInstructionDelta && !record?.ompDirectory))) {
				const result = await this.persistBinding(createdBinding);
				published = result.retained;
				if (this.requiresDirectory(createdBinding) && !published) throw new AntigravityAcpError("protocol", "ACP branch was not retained");
			}
			this.assertEpoch(epoch);
			this.resolvedBindings.add(createdBinding);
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
				void createdBinding.bridge?.close().catch(() => undefined);
				void createdBinding.relayBridge?.close().catch(() => undefined);
				const current = this.bindings.get(key);
				if (current) void current.then((value) => {
					if (value === createdBinding && this.bindings.get(key) === current && (!createdBinding.ompInvalidated || !createdBinding.ompDropPromise)) this.bindings.delete(key);
				}).catch(() => undefined);
			}).catch(() => undefined);
			return createdBinding;
		} catch (error) {
			if (session?.sessionId && !restored && !published && binding?.ompRecord?.acpSessionId !== session.sessionId && !binding?.ompInvalidated) {
              if (route.kind === "shadow") await closeAcpSession(connection, session.sessionId);
              try { await connection.discardSession?.(session.sessionId); } catch {}
            }
			await Promise.allSettled([connection.close(), bridge?.close(), relayBridge?.close()]);
			// A failed attach can still have delivered a completed compaction.
			// Drain notifications before releasing the route, even on RPC failure.
			try {
				if (piSessionId && !leaseLost) {
					for (const id of compacted) await this.sessionStore?.clearForkEvidenceIfMatches(piSessionId, id);
				}
			} finally {
				await releaseLease?.();
			}
			throw error;
		}
	}

	private ompInvalidateForkEvidence(binding: Binding): void {
		if (binding.ompPendingForkTurn) binding.ompPendingForkTurn.anchorInvalidated = true;
		if (!binding.ompHistory) return;
		binding.ompHistory = invalidateHistory(binding.ompHistory);
		// An outstanding save reconciles the generation before confirmation or publication.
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
			const cleared = await this.sessionStore.clearForkEvidenceIfMatches(binding.piSessionId, id);
			if (cleared && binding.ompRecord?.ompDirectory) {
				const current = await this.ompReadDirectory(binding.piSessionId);
				if (!current || current.acpSessionId !== id) return false;
				binding.ompRecord = current;
				binding.ompHistory = current.ompDirectory?.active;
			}
			return cleared;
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
		const message = binding.writer?.message;
		const complete = clean && stopReason === "end_turn" && turn && !turn.anchorInvalidated &&
			!turn.sawMutedOrHiddenActivity && !binding.ompUnabsorbedToolBoundary && !binding.permission && !binding.pendingTools.size &&
			message?.content.some(block => block.type === "text" && block.text.trim());
		const settled = !!complete && binding.delivery.open().length === 0;
		if (binding.ompHistory) {
			const history = binding.ompHistory;
			let boundaryId: string | undefined;
			let anchors = history.anchors;
			if (complete && turn && message && binding.ompConversationFingerprint && binding.expectedAssistantFingerprint &&
				binding.ompExpectedAssistantNormalized && binding.ompCompletedModelId) {
				boundaryId = crypto.randomUUID();
				message.ompAcpBoundaryId = boundaryId;
				const boundary: HistoryBoundary = {
					boundaryId, acpModelId: binding.ompCompletedModelId, messageCount: binding.messageCount,
					instructionsFingerprint: binding.instructionsFingerprint, historyFingerprint: binding.historyFingerprint,
					conversationFingerprint: binding.ompConversationFingerprint, expectedAssistantFingerprint: binding.expectedAssistantFingerprint,
					expectedAssistantNormalized: binding.ompExpectedAssistantNormalized,
					pruned: binding.ompPrunedCheckpoint, images: binding.ompImageCheckpoint,
				};
				const anchor = mintTurnAnchor(boundary, turn, stopReason, settled);
				if (anchor) anchors = [...anchors.filter(a => a.messageId !== anchor.messageId), anchor];
			}
			binding.ompHistory = { ...history, anchors, boundaryId };
		}
		const lastActive = Date.now();
		const confirming = clean && stopReason === "end_turn" && binding.ompForkUnconfirmed === true;
		const { persisted, retained } = await this.persistBinding(binding, lastActive, confirming);
		if (confirming && persisted && retained && !binding.ompInvalidated && !binding.needsReconstruction) {
			binding.ompForkUnconfirmed = undefined;
		}
		const routed = binding.connection as AntigravityAcpConnection & OmpRoutedConnection;
		if (binding.ompNavigation && !binding.ompNavigation.isCurrent()) return { persisted, retained };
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
				observer.setServerManagedMark(piSessionId, {
					catalogModelId, cwd: binding.cwd, wireMode: binding.mode, lastActive,
					navigationEpoch: binding.ompNavigation?.epoch ?? 0, acpSessionId: binding.session.sessionId,
					generation: binding.ompHistory?.generation ?? 0,
				});
			}
		}
		// A queued duplicate still needs the completion proof when the disk row was evicted.
		return { persisted, retained };
	}

	private async ompUndoMarker(binding: Binding, before: SavedSessionRecord): Promise<void> {
		const marker = binding.ompRecord;
		const original = before.ompDirectory?.active;
		if (!this.sessionStore || !original || !marker?.ompInFlight || !marker.ompDirectory ||
			marker.acpSessionId !== before.acpSessionId || marker.ompDirectory.active.generation !== original.generation) return;
		const next = nextDirectory(marker, before, binding.ompPendingForkTurn?.anchorInvalidated ? invalidateHistory(original) : original);
		// A concurrent owner or a failed reconciliation leaves the marker in
		// place. Never restore a pre-switch snapshot or retry a dispatched turn.
		try {
			const result = await this.sessionStore.commitDirectory(marker.piSessionId, marker.ompDirectory.revision, next);
			if (result === "committed") {
				binding.ompRecord = next;
				binding.ompHistory = next.ompDirectory.active;
				binding.ompInFlight = false;
			}
			else this.ompCompletedAdmissions.delete(binding.key);
		} catch {
			this.ompCompletedAdmissions.delete(binding.key);
		}
	}

	private requiresDirectory(binding: Binding): boolean {
		return binding.route.kind === "main" && !!binding.piSessionId &&
			typeof this.sessionStore?.commitDirectory === "function";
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
		const pending = pendingDeliveryProofs(binding.delivery.settledOpen());
		const checkpoint: SavedSessionRecord = {
			...(pending ? { ompPendingDeliveries: pending } : {}),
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
		const previous = binding.ompRecord;
		const history = binding.ompHistory;
		const next = this.requiresDirectory(binding)
			? nextDirectory(previous, checkpoint, {
				...history, lastUsed: lastActive,
				boundaryId: binding.ompCancelledCheckpoint ? undefined : history?.boundaryId,
				pruned: binding.ompPrunedCheckpoint, images: binding.ompImageCheckpoint,
			}) : undefined;
		binding.ompSavingForkEvidence = true;
		try {
			if (!next) retained = (await this.sessionStore.save(checkpoint)) !== false;
			else {
				const result = await this.sessionStore.commitDirectory(checkpoint.piSessionId, previous?.ompDirectory?.revision, next);
				if (result === "conflict") throw new AntigravityAcpError("protocol", "ACP session directory changed before commit");
				retained = result === "committed";
				if (retained) {
					binding.ompRecord = next;
					if (binding.ompHistory === history) binding.ompHistory = next.ompDirectory.active;
					for (const parked of previous?.ompDirectory?.parked ?? []) {
						if (!branchAt(next, parked.acpSessionId)) this.retainedDelivery.release(binding.key, parked.acpSessionId);
					}
				}
			}
		} catch (error) {
			// A lock-release error after rename is distinguishable from a write
			// failure only by the preallocated revision, not by the session ID.
			const stored = await this.ompReadDirectory(checkpoint.piSessionId).catch(() => undefined);
			if (next) {
				if (stored?.ompDirectory?.revision === next.ompDirectory.revision) {
					binding.ompRecord = stored;
					if (binding.ompHistory === history) binding.ompHistory = stored.ompDirectory.active;
				} else if (!stored || stored.ompDirectory?.revision !== previous?.ompDirectory?.revision) {
					binding.ompInvalidated = true;
				}
			}
			if (!next || !stored?.ompInFlight || binding.ompInvalidated) this.ompReconcileCompletedAdmission(binding.key, stored);
			if (history && binding.ompHistory?.generation !== history.generation) await this.ompClearStoredEvidence(binding, checkpoint.acpSessionId);
			throw error;
		} finally {
			binding.ompSavingForkEvidence = false;
		}
		if (retained && history && binding.ompHistory?.generation !== history.generation) {
			retained = await this.ompClearStoredEvidence(binding, checkpoint.acpSessionId);
		}
		if (retained && !pending) this.retainedDelivery.release(binding.key, checkpoint.acpSessionId);
		if (!next || !checkpoint.ompInFlight) this.ompReconcileCompletedAdmission(binding.key, checkpoint);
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
		if (binding.pendingTools.has(invocation.id)) {
			return Promise.resolve({
				content: [{ type: "text", text: "Duplicate tool call ID" }],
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
				clearTimeout(binding.toolBatchTimer);
				if (INTERACTIVE_TOOL_NAMES[invocation.name]) {
					// Interactive tools open a host-owned prompt (e.g. `ask` renders
					// a form). Yielding on the batch timer would end the stream
					// before the host opens it, leaving its input unfocused.
					this.yieldToolBoundary(binding);
				} else {
					binding.toolBatchTimer = setTimeout(() => {
						binding.toolBatchTimer = undefined;
						this.yieldToolBoundary(binding);
					}, TOOL_BATCH_MS);
					binding.toolBatchTimer.unref();
				}
			} catch {
				binding.pendingTools.delete(invocation.id);
				release?.();
				resolve({ content: [{ type: "text", text: "Pi could not accept the tool call" }], isError: true });
			}
		});
	}

	// agy 1.6 drops MCP audio and offloads other MCP media to files, so audio
	// and video reach the model as an ACP steer of the running turn: the
	// matching <tool_result> prompt block carries them while the MCP call is
	// still parked, and the MCP reply only points at it. Images stay in the reply.
	private async deliverToolMedia(binding: Binding | undefined, callId: string, toolName: string, result: CallToolResult): Promise<CallToolResult> {
		const media = result.content.filter(block => block.type === "audio" || (block.type === "resource" && "blob" in block.resource));
		if (media.length === 0) return result;
		const rest = result.content.filter(block => !media.includes(block));
		const escapeAttr = (value: string) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
		const open = `<tool_result id="${escapeAttr(callId)}" name="${escapeAttr(projectedMcpName(toolName))}"${result.isError ? ' error="true"' : ""}>`;
		const blocks: TransferBlock[] = [{ type: "text", text: open }];
		for (const block of media) {
			if (block.type === "audio") blocks.push({ type: "audio", data: block.data, mimeType: block.mimeType });
			else if (block.type === "resource" && "blob" in block.resource) {
				blocks.push({ type: "resource", resource: { uri: block.resource.uri, mimeType: block.resource.mimeType ?? "application/octet-stream", blob: block.resource.blob } });
			}
		}
		blocks.push({ type: "text", text: "</tool_result>" });
		try {
			if (!binding) throw new AntigravityAcpError("invalid_input", "No ACP session holds this tool call");
			if (binding.abortRequested) throw abortError();
			const frameCap = (binding.connection.maxFrameBytes ?? DEFAULT_MAX_VIDEO_FRAME_BYTES) - VIDEO_FRAME_ENVELOPE_RESERVE_BYTES;
			const payloadChars = blocks.reduce((sum, block) => sum + mediaPayloadChars(block), 0);
			if (payloadChars > frameCap) {
				return {
					...result,
					content: [...rest, { type: "text", text: `[${media.length} audio/video attachment(s) omitted: encoded payload (${payloadChars} bytes) exceeds ACP frame budget (${frameCap} bytes)]` }],
				};
			}
			await binding.connection.steer({
				sessionId: binding.session.sessionId,
				prompt: adaptPromptBlocks(blocks, binding.initialize.agentCapabilities?.promptCapabilities),
			});
			return { ...result, content: [...rest, { type: "text", text: `[Media delivered in the matching ${open} prompt block]` }] };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			return { ...result, content: [...rest, { type: "text", text: `[${media.length} audio/video attachment(s) omitted: delivery to the model failed: ${reason}]` }] };
		}
	}

	private requestPermission(
		binding: Binding | undefined,
		request: RequestPermissionRequest,
	): Promise<RequestPermissionResponse> {
		if (binding?.ompSeedGuard && request.sessionId === binding.session.sessionId) binding.ompSeedGuard.rejectTool();
		if (!binding?.ompExecuting || binding.oneOff || binding.route.kind === "shadow" ||
			!binding.writer || binding.writer.finished || binding.permission || binding.pendingTools.size > 0 || binding.abortRequested ||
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
		if (!binding.ompExecuting || !binding.writer || (binding.ompNavigation && !binding.ompNavigation.isCurrent())) return;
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
		if (!entries.length) return;
		const record = binding.ompRecord;
		if (record?.ompDirectory && record.acpSessionId === binding.session.sessionId) {
			this.retainedDelivery.retain(binding.key, record, record.ompDirectory.active.generation, entries);
		} else {
			this.retainedDelivery.retainRetry(binding.key, binding.pendingContextCount, contextFingerprint, entries);
		}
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
              if (current && (await current.catch(() => undefined)) === binding && this.bindings.get(key) === current) this.bindings.delete(key);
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

	private createConnection(options: AntigravityConnectionOptions, accountId?: string): AntigravityAcpConnection {
		this.assertActive();
		const connection = this.connectionFactory(options);
		this.connectionAccounts.set(connection, accountId);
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
	historySeedSteps?: number;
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
		if (block.type === "audio") {
			if (capabilities?.audio !== true) {
				throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise audio input");
			}
			if (typeof block.data !== "string" || typeof block.mimeType !== "string") {
				throw new AntigravityAcpError("invalid_input", "ACP audio prompt block is missing data or mimeType");
			}
			output.push({ type: "audio", data: block.data, mimeType: block.mimeType });
			continue;
		}
		if (block.type === "resource") {
			const resource = block.resource;
			if (!resource) continue;
			if (typeof resource.blob === "string") {
				if (capabilities?.embeddedContext !== true) {
					throw new AntigravityAcpError("invalid_input", "This Antigravity ACP runtime did not advertise embedded resources for video input");
				}
				output.push({ type: "resource", resource: { uri: resource.uri, mimeType: resource.mimeType, blob: resource.blob } });
				continue;
			}
			if (capabilities?.embeddedContext !== true) {
				output.push({ type: "text", text: resource.text ?? "" });
				continue;
			}
			output.push({ type: "resource", resource: { uri: resource.uri, mimeType: resource.mimeType, text: resource.text ?? "" } });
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
		historySeedSteps: parts.historySeedSteps,
		estimatedContextTokens: parts.estimatedContextTokens,
		prompt: adaptPromptBlocks(parts.prompt, capabilities),
		seedSteps: parts.seedSteps ? parts.seedSteps.map(step => adaptPromptBlocks(step, capabilities)) : undefined,
	};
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

const shadowMessageFingerprintMemo = createHistoryFingerprintMemo();

function shadowMessageFingerprint(message: SideMessage): string {
	const content = message.role === "system" ? message.content : normalizeHistoryContent(message.content);
	if (content === undefined) throw new AntigravityAcpError("invalid_input", "Invalid side history content");
	const value = message.role === "toolResult"
		? { role: message.role, toolCallId: message.toolCallId, toolName: message.toolName, content, isError: message.isError }
		: { role: message.role, content };
	return shadowMessageFingerprintMemo(message, value, () => createHash("sha256").update(canonicalJson(value)).digest("hex"));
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
		(layout.mainLength < checkpoint.absorbed || !(checkpoint.mainCheckpoint?.hasToolResults || checkpoint.mainCheckpoint?.hasAssistantRewrites) ||
			matchPrunedHistoryCheckpoint(checkpoint.mainCheckpoint, mainMessages.slice(0, checkpoint.absorbed),
				(_message, index) => layout.fingerprints[index]!, { assistantProof: assistantRewriteProof }).kind !== "matched")) {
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

function toMcpToolResult(message: ToolResultMessage, media: MediaSupport = NO_MEDIA, artifactsDir?: string): CallToolResult {
	// OMP's audio and video blocks are newer than @earendil-works/pi-ai 1.10.0 ToolResultMessage.
	const blocks = message.content as ReadonlyArray<{
		type: string; text?: string; data?: string; mimeType?: string;
		sourcePath?: string; videoId?: string; preview?: { type?: string; data?: string; mimeType?: string };
		metadata?: Record<string, unknown>;
	}>;
	const mediaOptions = artifactsDir ? { artifactsDir } : undefined;
	return {
		content: blocks.map((block): CallToolResult["content"][number] => {
			const converted: TransferBlock = isOmpMediaBlock(block) ? mediaPromptBlock(block, media, mediaOptions) : block;
			if (converted.type === "image") return { type: "image", data: converted.data ?? "", mimeType: converted.mimeType ?? "" };
			if (converted.type === "audio") return { type: "audio", data: converted.data ?? "", mimeType: converted.mimeType ?? "" };
			if (converted.type === "resource" && converted.resource?.blob !== undefined) {
				return { type: "resource", resource: { uri: converted.resource.uri, mimeType: converted.resource.mimeType, blob: converted.resource.blob } };
			}
			return { type: "text", text: converted.text ?? "" };
		}),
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

function finishPrompt(writer: PiEventWriter, reason: PromptResponse["stopReason"]): void {
	if (reason === "refusal") throw new AcpFailure("refusal", "Antigravity refused the request");
	writer.done(reason === "max_tokens" || reason === "max_turn_requests" ? "length" : "stop");
}

function cancelOneOff(binding: Binding, writer = binding.writer): void {
	if (!binding.oneOff || binding.oneOff.signal.aborted) return;
	abortTurn(binding);
	// A default AbortError means steering on normal sessions. Here even a
	// reason-less caller abort must reach session/cancel immediately.
	binding.oneOff.abort(new Error("One-off request ended"));
	if (writer && !writer.finished) writer.fail(abortError(), true);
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

// A live agy process never refreshes its OAuth token; the first model call
// after expiry fails auth before anything streams. The stream re-dispatches
// once on a fresh process, and the rebuild reseeds history from OMP, so an
// idle hour costs one seamless retry instead of a sign-in error.
class AcpAuthReplay extends Error {
	constructor(readonly original?: unknown) {
		super("Antigravity auth expired mid-session; replaying once on a fresh process");
	}
}

function isQuotaFailure(error: unknown): boolean {
	if (error instanceof AntigravityAcpError && error.code === "quota") return true;
	const classified = classifyAcpFailure(error);
	return isAcpFailure(classified) && classified.code === "quota";
}

function isProcessReplayFailure(error: unknown): boolean {
	const classified = classifyAcpFailure(error);
	if (isAcpFailure(classified) && classified.code === "auth") return true;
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
		if (isAcpFailure(classified)) {
			if (!seed) return classified;
			// API detail can quote the transcript. Emit only a recognized cause
			// that the stream writer can still classify without the raw detail.
			return new AcpFailure(classified.code, `Antigravity ended history seed step ${seed.stepIndex}/${seed.stepCount} with its own error banner: ${acpFailureHint(classified.code)}`,
				classified.requiresCompaction ? { requiresCompaction: true } : undefined);
		}
	}
	if (fixedTerminal) {
		const classified = classifyAcpFailure(new Error(fixedTerminal), context);
		const code = isAcpFailure(classified) ? classified.code : "server";
		const message = seed
			? `Antigravity ended history seed step ${seed.stepIndex}/${seed.stepCount} with its own error banner (${fixedTerminal})`
			: `Antigravity ended the turn with its own error banner (${fixedTerminal})${hadOutput ? "" : " and produced no output"}`;
		return new AcpFailure(code, message,
			isAcpFailure(classified) && classified.requiresCompaction ? { requiresCompaction: true } : undefined);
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
