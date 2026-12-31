// Keep ACP v1 with the draft fields Antigravity already sends (notably prompt usage).
import {
	client,
	methods,
	type ClientConnection,
	PROTOCOL_VERSION,
	RequestError,
	type AuthenticateRequest,
	type AvailableCommand,
	type InitializeResponse,
	type ListSessionsResponse,
	type McpServer,
	type NewSessionRequest,
	type PromptRequest,
	type PromptResponse,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";

import { isCanonicalForkMessageId, targetedForkMeta } from "../../tool-routing.ts";
import { PACKAGE_VERSION } from "../constants.ts";
import { boundedNdjsonStream, DEFAULT_MAX_FRAME_BYTES, validateMaxFrameBytes } from "./bounded-stream.ts";
import { abortError, AcpOperationTimeoutError, AntigravityAcpError, redact } from "./errors.ts";
import { ResourceExhaustionTracker } from "./quota.ts";
import { AntigravityProcess, type AntigravityProcessOptions, type AntigravityTransport } from "../process.ts";
import { SharedDaemonTransport, type SharedDaemonClientOptions } from "./shared-daemon-client.ts";
import { PromptWatchdog } from "./prompt-watchdog.ts";
import {
	decodeSessionState,
	findSessionSelector,
	type AcpNewSessionResponse,
	type SessionState,
} from "./session-state.ts";

const DEFAULT_OPERATION_TIMEOUT_MS = 120_000;
const DEFAULT_STEER_TIMEOUT_MS = 120_000;
export const SUPERSEDED_SESSION_CLOSE_TIMEOUT_MS = 1_500;

/**
 * Official ACP session `_meta`. The SDK forwards the object verbatim, so
 * routing callers hand over the pure builder's output. The fork transport
 * also verifies its required target survived routing.
 */
export type SessionMeta = NonNullable<NewSessionRequest["_meta"]>;

export interface TargetedForkInput {
	readonly sessionId: string;
	readonly cwd: string;
	readonly mcpServers: McpServer[];
	readonly messageId: string;
	/** Replace the v2 system append; omit it for legacy v1 sessions. */
	readonly includeSystemPrompt: boolean;
}

export interface TargetedForkMeta extends SessionMeta {
	readonly jetbrains: { readonly air: { readonly fork: { readonly messageId: string } } };
}

/** A distinct child exists server-side and can be closed despite invalid session state. */
export class AcpForkSetupError extends AntigravityAcpError {
	constructor(readonly childSessionId: string, message: string, cause?: unknown) {
		super("protocol", message, { cause });
		this.name = "AcpForkSetupError";
	}
}

/** Only explicit RPC rejections permit trying another recovery position. */
export function classifyRecoveryFailure(error: unknown): "unsupported" | "rejected" | "uncertain" {
	if (error instanceof AcpForkSetupError) return "rejected";
	const rpc = error instanceof AntigravityAcpError ? error.cause : error;
	if (!(rpc instanceof RequestError)) return "uncertain";
	switch (rpc.code) {
		case -32601: return "unsupported";
		case -32602: // Invalid params, including a rejected fork point.
		case -32002: // ACP resource/session not found.
			return "rejected";
		default: return "uncertain";
	}
}

export interface AntigravityConnectionHandlers {
	onUpdate?: (notification: SessionNotification) => void | Promise<void>;
	onPermission?: (request: RequestPermissionRequest) => Promise<RequestPermissionResponse>;
	onActivity?: (sessionId: string) => void | Promise<void>;
	/** A tool or permission attempt hidden from the ordinary OMP handlers. */
	onHiddenToolAttempt?: (sessionId: string) => void;
}

export interface AntigravityConnectionOptions extends AntigravityProcessOptions {
	handlers?: AntigravityConnectionHandlers;
	initializeTimeoutMs?: number;
	operationTimeoutMs?: number;
	/** No inbound progress while the model is idle (default 10 minutes). */
	promptIdleTimeoutMs?: number;
	/** No inbound progress while a tool/permission is outstanding (default 60 minutes). */
	promptWorkIdleTimeoutMs?: number;
	/** Maximum wait for agy to adopt a mid-turn steer (default 120 seconds). */
	steerTimeoutMs?: number;
	maxFrameBytes?: number;
	sharedDaemon?: SharedDaemonClientOptions;
}

export class AntigravityAcpConnection {
	readonly process: AntigravityTransport;
	readonly initialized: Promise<InitializeResponse>;
	readonly maxFrameBytes: number;
	private readonly connection: ClientConnection;
	private readonly operationTimeoutMs: number;
	private readonly steerTimeoutMs: number;
	private readonly promptIdleTimeoutMs: number;
	private readonly promptWorkIdleTimeoutMs: number;
	private readonly watchdogs = new Map<string, PromptWatchdog>();
	private readonly exhaustion = new Map<string, ResourceExhaustionTracker>();
	// Per session: running prompt adoption signal, active steer, and serialization queue.
	private readonly runningPrompts = new Map<string, Promise<boolean>>();
	private readonly steers = new Map<string, Promise<PromptResponse>>();
	private readonly steerQueues = new Map<string, Promise<void>>();
	private readonly protocolFailure: Promise<never>;
	private readonly processFailure: Promise<never>;
	private readonly sessions = new Map<string, SessionState>();
	private readonly attaching = new Map<string, readonly AvailableCommand[] | undefined>();
	protected readonly usageCommands = new Set<string>();
	protected readonly usageCommandWaiters = new Map<string, Set<(available: boolean) => void>>();
	private handlers: AntigravityConnectionHandlers;
	private closePromise?: Promise<void>;

	constructor(options: AntigravityConnectionOptions) {
		this.handlers = options.handlers ?? {};
		this.operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
		this.steerTimeoutMs = options.steerTimeoutMs ?? DEFAULT_STEER_TIMEOUT_MS;
		this.promptIdleTimeoutMs = options.promptIdleTimeoutMs ?? 10 * 60_000;
		this.promptWorkIdleTimeoutMs = options.promptWorkIdleTimeoutMs ?? 60 * 60_000;
		// Validate before spawning a process, including programmatic timeout overrides.
		new PromptWatchdog(this.promptIdleTimeoutMs, this.promptWorkIdleTimeoutMs, () => undefined).dispose();
		this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
		validateMaxFrameBytes(this.maxFrameBytes);
		this.process = options.sharedDaemon
			? new SharedDaemonTransport(options, options.sharedDaemon)
			: new AntigravityProcess(options);
		let rejectProtocolFailure!: (error: Error) => void;
		this.protocolFailure = new Promise<never>((_resolve, reject) => {
			rejectProtocolFailure = reject;
		});
		// Keep the rejection observed even if output fails while no request is
		// active. Individual operations still race against the original promise.
		void this.protocolFailure.catch(() => undefined);
		this.processFailure = this.process.exited.then(({ code, signal, stderrTail }) => {
			const status = signal ? `signal ${signal}` : `code ${String(code)}`;
			const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : "";
			throw new AntigravityAcpError(
				"process_exit",
				`Antigravity ACP process exited with ${status}${detail}`,
			);
		});
		// Process exit is expected during close; observe it here while active
		// operations race against the original rejecting promise below.
		void this.processFailure.catch(() => undefined);
		const stream = boundedNdjsonStream(this.process.output, this.process.input, {
			...(options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes }),
			onCompatibilityNoise: () => this.process.recordCompatibilityNoise(),
			onProtocolError: (error) => {
				rejectProtocolFailure(error);
				void this.close().catch(() => undefined);
			},
			closeOnProtocolError: true,
		});
		this.connection = client()
			.onRequest(methods.client.session.requestPermission, async ({ params: request }) => {
				if (this.attaching.has(request.sessionId)) return { outcome: { outcome: "cancelled" } };
				this.exhaustion.get(request.sessionId)?.noteProgress();
				const release = this.watchdogs.get(request.sessionId)?.beginPermission();
				try {
					return (await this.handlers.onPermission?.(request)) ?? { outcome: { outcome: "cancelled" } };
				} finally {
					release?.();
				}
			})
			.onNotification(methods.client.session.update, async ({ params: notification }) => {
				this.watchdogs.get(notification.sessionId)?.noteUpdate(notification);
				this.exhaustion.get(notification.sessionId)?.noteProgress();
				if (notification.update.sessionUpdate === "available_commands_update") {
					if (this.attaching.has(notification.sessionId)) {
						this.attaching.set(notification.sessionId, notification.update.availableCommands);
					} else this.updateUsageCommands(notification.sessionId, notification.update.availableCommands);
				} else if (notification.update.sessionUpdate === "config_option_update") {
					if (this.sessions.has(notification.sessionId) || this.attaching.has(notification.sessionId)) {
						this.updateSessionState(notification.sessionId, notification.update);
					}
				} else if (notification.update.sessionUpdate === "current_mode_update") {
					if (this.sessions.has(notification.sessionId) || this.attaching.has(notification.sessionId)) {
						const state = this.getSessionState(notification.sessionId);
						const modeSelector = findSessionSelector(state, "mode");
						const currentModeId = notification.update.currentModeId;
						this.sessions.set(notification.sessionId, {
							...state,
							...(state.modes
								? { modes: { ...state.modes, currentModeId } }
								: {}),
							...(modeSelector && state.configOptions
								? { configOptions: state.configOptions.map(option =>
									option.type === "select" && option.id === modeSelector.id
										? { ...option, currentValue: currentModeId }
										: option) }
								: {}),
						});
					}
				}
				// Loading history can replay complete transcripts, tool calls and
				// old usage. Only new compaction events can invalidate recovery.
				if (this.attaching.has(notification.sessionId) &&
					notification.update.sessionUpdate !== "compaction_update" &&
					notification.update.sessionUpdate !== "compaction_summary_chunk") return;
				await this.handlers.onUpdate?.(notification);
			})
			.connect(stream);
		// EOF can reject a pending RPC before the OS reports child exit.
		// Mark the transport unusable before callers can treat that rejection
		// as a recoverable server error.
		this.connection.signal.addEventListener("abort", () => {
			if (!this.closing && this.process.alive) void this.close().catch(() => undefined);
		}, { once: true });
		this.initialized = this.withDeadline(
			this.connection.agent.request(methods.agent.initialize, {
				protocolVersion: PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
					session: { compaction: {} },
				},
				clientInfo: {
					// Wire identity only: the ACP server gates some advertised models on
					// the client name, so this is not a dependency reference.
					name: "pi-antigravity-acp-provider",
					title: "Pi Antigravity ACP Provider",
					version: PACKAGE_VERSION,
				},
			}),
			options.initializeTimeoutMs ?? 30_000,
			"initialize",
		);
		// Initialization can outlive a cancelled catalog refresh.
		void this.initialized.catch(() => undefined);
	}

	setHandlers(handlers: AntigravityConnectionHandlers): void {
		this.handlers = handlers;
	}

	async initialize(signal?: AbortSignal): Promise<InitializeResponse> {
		const response = await this.withAbort(this.initialized, signal);
		if (response.protocolVersion !== PROTOCOL_VERSION) {
			await this.close();
			throw new AntigravityAcpError(
				"protocol",
				`Unsupported ACP protocol version ${String(response.protocolVersion)}`,
			);
		}
		return response;
	}

	async authenticate(
		request: AuthenticateRequest,
		signal?: AbortSignal,
		timeoutMs = 180_000,
	): Promise<void> {
		await this.initialize(signal);
		await this.withAbort(
			this.withDeadline(this.connection.agent.request(methods.agent.authenticate, request), timeoutMs, "authenticate"),
			signal,
		);
	}

	async newSession(
		cwd: string,
		signal?: AbortSignal,
		mcpServers: McpServer[] = [],
		meta?: SessionMeta,
	): Promise<AcpNewSessionResponse> {
		await this.initialize(signal);
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.new, { cwd, mcpServers, ...(meta === undefined ? {} : { _meta: meta }) }),
				this.operationTimeoutMs,
				"session/new",
			),
			signal,
		);
		if (typeof response?.sessionId !== "string" || !response.sessionId || this.hasSessionState(response.sessionId)) {
			throw new AntigravityAcpError("protocol", "Invalid ACP new-session response");
		}
		const session = { ...response, ...decodeSessionState(response) };
		this.sessions.set(session.sessionId, session);
		const commands = (response as { availableCommands?: AvailableCommand[] | null }).availableCommands;
		if (commands) this.updateUsageCommands(session.sessionId, commands);
		return session;
	}

	async loadSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
		meta?: SessionMeta,
		_includeSystemPrompt = true,
	): Promise<SessionState> {
		return this.attachSession("load", sessionId, cwd, mcpServers, signal, meta);
	}

	async resumeSession(
		sessionId: string,
		cwd: string,
		mcpServers: McpServer[] = [],
		signal?: AbortSignal,
		meta?: SessionMeta,
		_includeSystemPrompt = true,
	): Promise<SessionState> {
		return this.attachSession("resume", sessionId, cwd, mcpServers, signal, meta);
	}

	private async attachSession(
		method: "resume" | "load", sessionId: string, cwd: string,
		mcpServers: McpServer[], signal?: AbortSignal, meta?: SessionMeta,
	): Promise<SessionState> {
		await this.initialize(signal);
		if (this.attaching.has(sessionId) || this.watchdogs.has(sessionId)) {
			throw new AntigravityAcpError("invalid_input", "Cannot attach a busy ACP session");
		}
		const previous = this.sessions.get(sessionId);
		this.attaching.set(sessionId, undefined);
		try {
			const response = await this.withAbort(this.withDeadline(
				this.connection.agent.request(methods.agent.session[method], { sessionId, cwd, mcpServers, ...(meta === undefined ? {} : { _meta: meta }) }),
				this.operationTimeoutMs, `session/${method}`,
			), signal);
			if (response && "sessionId" in response && response.sessionId !== sessionId) {
				throw new AntigravityAcpError("protocol", "Conflicting ACP session identity on restore");
			}
			const commands = this.attaching.get(sessionId);
			const state = this.updateSessionState(sessionId, response);
			if (commands && !(response && typeof response === "object" && "availableCommands" in response)) {
				this.updateUsageCommands(sessionId, commands);
			}
			return state;
		} catch (error) {
			// Configuration updates sent before a rejection are provisional.
			if (previous) this.sessions.set(sessionId, previous);
			else this.sessions.delete(sessionId);
			throw error;
		} finally {
			this.attaching.delete(sessionId);
		}
	}

	async forkSession(input: TargetedForkInput, signal?: AbortSignal): Promise<AcpNewSessionResponse> {
		if (signal?.aborted) throw abortError();
		const { sessionId, cwd, mcpServers, messageId } = input;
		if (!isCanonicalForkMessageId(messageId)) {
			throw new AntigravityAcpError("invalid_input", "Invalid ACP fork message ID");
		}
		this.assertForkSourceAvailable(sessionId);
		const _meta = await this.forkSessionMeta(input, targetedForkMeta(messageId));
		if (signal?.aborted) throw abortError();
		this.assertForkSourceAvailable(sessionId);
		// The routing hook returns generic metadata, not a guaranteed target.
		const routed = _meta as Partial<TargetedForkMeta>;
		if (routed.jetbrains?.air?.fork?.messageId !== messageId) {
			throw new AntigravityAcpError("protocol", "ACP fork metadata did not preserve its target");
		}

		// Once dispatched this non-idempotent request must settle so the caller
		// can clean up a created child even when publication has been cancelled.
		const response = await this.withDeadline(
			this.connection.agent.request(methods.agent.session.fork, { sessionId, cwd, mcpServers, _meta }),
			this.operationTimeoutMs,
			"session/fork",
		);
		const childId = response?.sessionId;
		if (typeof childId !== "string" || !childId || childId === sessionId || this.hasSessionState(childId)) {
			throw new AntigravityAcpError("protocol", "Invalid or conflicting ACP fork session ID");
		}
		let state: SessionState;
		try {
			state = decodeSessionState(response);
		} catch (cause) {
			this.sessions.set(childId, {});
			throw new AcpForkSetupError(childId, "Invalid ACP fork session configuration", cause);
		}
		const commands = response && typeof response === "object"
			? (response as { availableCommands?: AvailableCommand[] | null }).availableCommands
			: undefined;
		const session = { ...response, ...state, ...(commands === undefined ? {} : { availableCommands: commands }) };
		this.sessions.set(childId, session);
		if (commands) this.updateUsageCommands(childId, commands);
		return session;
	}

	protected async forkSessionMeta(_input: TargetedForkInput, target: TargetedForkMeta): Promise<SessionMeta> {
		return target;
	}

	private assertForkSourceAvailable(sessionId: string): void {
		if (!this.hasSessionState(sessionId) || this.watchdogs.has(sessionId)) {
			throw new AntigravityAcpError("invalid_input", "ACP fork requires a loaded session with no active prompt");
		}
	}

	async setModel(sessionId: string, modelId: string, signal?: AbortSignal): Promise<void> {
		await this.initialize(signal);
		if (await this.setSelector(sessionId, "model", modelId, signal)) return;
		// Older official Antigravity builds still implement this removed draft
		// method. Use the SDK's supported generic request API, not private internals.
		await this.withAbort(
			this.withDeadline(
				this.connection.agent.request("session/set_model", { sessionId, modelId }),
				this.operationTimeoutMs,
				"session/set_model",
			),
			signal,
		);
		const state = this.getSessionState(sessionId);
		if (state.models) this.sessions.set(sessionId, { ...state, models: { ...state.models, currentModelId: modelId } });
	}

	async setMode(sessionId: string, modeId: string, signal?: AbortSignal): Promise<void> {
		await this.initialize(signal);
		if (await this.setSelector(sessionId, "mode", modeId, signal)) return;
		await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.setMode, { sessionId, modeId }),
				this.operationTimeoutMs,
				"session/set_mode",
			),
			signal,
		);
		const state = this.getSessionState(sessionId);
		if (state.modes) this.sessions.set(sessionId, { ...state, modes: { ...state.modes, currentModeId: modeId } });
	}

	getSessionState(sessionId: string): SessionState {
		return this.sessions.get(sessionId) ?? {};
	}

	protected hasSessionState(sessionId: string): boolean {
		return this.sessions.has(sessionId);
	}

	/** A parked Pi tool gets the bounded work-inactivity window, not an absolute deadline. */
	holdPromptWatchdog(sessionId: string): () => void {
		return this.watchdogs.get(sessionId)?.hold() ?? (() => undefined);
	}

	/**
	 * Send `request` while this session's prompt is running. agy adopts it as a
	 * steer of the same turn and settles the running prompt; that prompt() call
	 * then resolves with the steer's final response instead. Resolves once agy
	 * settled the running prompt, i.e. accepted the steer. A parked MCP call
	 * keeps waiting through it, so tool-result media can precede its reply.
	 */
	async steer(request: PromptRequest): Promise<void> {
		const sessionId = request.sessionId;
		if (!this.runningPrompts.has(sessionId)) {
			throw new AntigravityAcpError("invalid_input", "No ACP prompt is running for this session to steer");
		}
		// Serialize concurrent steers (e.g. parallel media tool calls) so each waits
		// for the previous steer to be adopted instead of dropping attachments.
		const previous = this.steerQueues.get(sessionId) ?? Promise.resolve();
		const run = previous.catch(() => undefined).then(() => this.sendSteer(request));
		const tail = run.catch(() => undefined);
		this.steerQueues.set(sessionId, tail);
		try {
			await run;
		} finally {
			if (this.steerQueues.get(sessionId) === tail) this.steerQueues.delete(sessionId);
		}
	}

	private async sendSteer(request: PromptRequest): Promise<void> {
		const sessionId = request.sessionId;
		const running = this.runningPrompts.get(sessionId);
		if (!running) throw new AntigravityAcpError("invalid_input", "No ACP prompt is running for this session to steer");
		if (this.steers.has(sessionId)) throw new AntigravityAcpError("invalid_input", "An ACP steer is already pending for this session");
		const pending = this.connection.agent.request(methods.agent.session.prompt, request).catch((error: unknown) => { throw classifyError(error); });
		this.steers.set(sessionId, pending);
		const rejected = pending.then(() => new Promise<never>(() => undefined), (error: unknown) => {
			if (this.steers.get(sessionId) === pending) this.steers.delete(sessionId);
			throw error;
		});
		void rejected.catch(() => undefined);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				if (this.steers.get(sessionId) === pending) this.steers.delete(sessionId);
				void this.cancel(sessionId).catch(() => undefined);
				reject(new AntigravityAcpError("timeout", `Antigravity ACP steer was not accepted within ${this.steerTimeoutMs}ms`));
			}, this.steerTimeoutMs);
			timer.unref?.();
		});
		try {
			const adopted = await Promise.race([running, rejected, timedOut]);
			if (!adopted) {
				if (this.steers.get(sessionId) === pending) this.steers.delete(sessionId);
				throw new AntigravityAcpError("protocol", "ACP prompt ended before accepting the steer");
			}
		} finally {
			if (timer) clearTimeout(timer);
		}
	}

	async prompt(request: PromptRequest, signal?: AbortSignal): Promise<PromptResponse> {
		if (signal?.aborted) throw abortError();
		const pending = this.withProgressWatchdog(request);
		if (!signal) return pending;

		return new Promise<PromptResponse>((resolve, reject) => {
			let settled = false;
			let aborting = false;
			let cancelTimer: ReturnType<typeof setTimeout> | undefined;
			const finish = (callback: () => void) => {
				if (settled) return;
				settled = true;
				if (cancelTimer) clearTimeout(cancelTimer);
				signal.removeEventListener("abort", onAbort);
				callback();
			};
			const onAbort = () => {
				if (aborting) return;
				aborting = true;
				void this.cancel(request.sessionId).catch(() => undefined);
				cancelTimer = setTimeout(() => {
					void this.close().catch(() => undefined).finally(() => finish(() => reject(abortError())));
				}, 1_500);
				cancelTimer.unref?.();
			};
			signal.addEventListener("abort", onAbort, { once: true });
			if (signal.aborted) onAbort();
			pending.then(
				(value) => {
					if (aborting && this.process.alive && ['cancelled', 'end_turn'].includes(value.stopReason)) finish(() => resolve(value));
					else if (aborting) finish(() => reject(abortError()));
					else finish(() => resolve(value));
				},
				(error: unknown) => finish(() => reject(aborting ? abortError() : error)),
			);
		});
	}

	async cancel(sessionId: string): Promise<void> {
		await this.connection.agent.notify(methods.agent.session.cancel, { sessionId });
	}

	// The caller checks `sessionCapabilities.list` before enumerating. Listing
	// uses the same initialization, request deadline, and external cancellation.
	async listSessions(cwd: string, signal?: AbortSignal): Promise<ListSessionsResponse> {
		await this.initialize(signal);
		return this.withAbort(this.withDeadline(
			this.connection.agent.request(methods.agent.session.list, { cwd }),
			this.operationTimeoutMs,
			"session/list",
		), signal);
	}

	// `session/close` frees a session server-side and is optional in ACP. The
	// caller still closes the connection, so an unadvertised capability only
	// reports false instead of pretending the session was released. A hanging
	// close is bounded: process teardown and lease release must never wait for it.
	async closeSession(sessionId: string): Promise<boolean> {
		const initialize = await this.initialize().catch(() => undefined);
		if (!initialize?.agentCapabilities?.sessionCapabilities?.close) return false;
		try {
			await this.withDeadline(
				this.connection.agent.request(methods.agent.session.close, { sessionId }),
				this.operationTimeoutMs,
				"session/close",
			);
			this.sessions.delete(sessionId);
			return true;
		} catch {
			// A failed or timed-out close must report false so process teardown and
			// lease release can finish without waiting for the hung RPC.
			return false;
		}
	}

	async closeSupersededSession(sessionId: string, timeoutMs = SUPERSEDED_SESSION_CLOSE_TIMEOUT_MS): Promise<boolean> {
		const loaded = this.sessions.get(sessionId);
		if (!loaded || this.watchdogs.has(sessionId) || this.attaching.has(sessionId)) return false;
		const budget = Math.min(this.operationTimeoutMs, timeoutMs);
		let waiting = true;
		try {
			const closed = await this.withDeadline((async () => {
				const initialize = await this.initialized;
				if (!waiting || initialize.protocolVersion !== PROTOCOL_VERSION ||
					!initialize.agentCapabilities?.sessionCapabilities?.close) return false;
				await this.connection.agent.request(methods.agent.session.close, { sessionId });
				return true;
			})(), budget, "session/close", /* closeOnTimeout */ false);
			// Keep mutation outside the race so a late reply cannot unload a session.
			if (this.sessions.get(sessionId) !== loaded || this.attaching.has(sessionId)) return false;
			if (closed) this.sessions.delete(sessionId);
			return closed;
		} catch {
			return false;
		} finally {
			waiting = false;
		}
	}

	async releaseUnloadedSession(sessionId: string): Promise<void> {
		if (this.hasSessionState(sessionId)) return;
		this.usageCommands?.delete(sessionId);
		this.resolveUsageCommandWaiters(sessionId, false);
	}

	get closing(): boolean {
		return this.closePromise !== undefined;
	}

	async close(): Promise<void> {
		this.closePromise ??= this.process.close();
		await this.closePromise;
	}

	async discardSession(_sessionId: string): Promise<void> {}

	muteSteerChunks(_sessionId: string): void {}

	async confirmReplacement(_key: string, _sessionId: string): Promise<void> {}

	async retireForReplacement(_key: string, _sessionId: string): Promise<void> {}

	consumeNoticeCapture(_sessionId: string): import("../../agent-notices.ts").AgentNoticeCapture | undefined {
		return undefined;
	}

	private updateSessionState(sessionId: string, response: unknown): SessionState {
		const decoded = decodeSessionState(response);
		const commands = response && typeof response === "object"
			? (response as { availableCommands?: AvailableCommand[] | null }).availableCommands
			: undefined;
		const state = { ...this.sessions.get(sessionId), ...decoded, ...(commands === undefined ? {} : { availableCommands: commands }) };
		this.sessions.set(sessionId, state);
		if (commands) this.updateUsageCommands(sessionId, commands);
		return state;
	}

	protected updateUsageCommands(sessionId: string, commands: readonly AvailableCommand[]): void {
		const available = commands.some(command => command.name === "usage");
		if (available) this.usageCommands.add(sessionId);
		else this.usageCommands.delete(sessionId);
		this.resolveUsageCommandWaiters(sessionId, available);
	}

	protected resolveUsageCommandWaiters(sessionId: string, available: boolean): void {
		const waiters = this.usageCommandWaiters.get(sessionId);
		this.usageCommandWaiters.delete(sessionId);
		if (waiters) for (const settle of waiters) settle(available);
	}

	async waitForUsageCommand(sessionId: string, timeoutMs = 5_000, signal?: AbortSignal): Promise<boolean> {
		if (this.usageCommands.has(sessionId)) return true;
		if (timeoutMs <= 0 || signal?.aborted) return false;
		const { promise, resolve } = Promise.withResolvers<boolean>();
		let waiters = this.usageCommandWaiters.get(sessionId);
		if (!waiters) {
			waiters = new Set();
			this.usageCommandWaiters.set(sessionId, waiters);
		}
		const settle = (available: boolean) => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
			waiters.delete(settle);
			if (!waiters.size && this.usageCommandWaiters.get(sessionId) === waiters) this.usageCommandWaiters.delete(sessionId);
			resolve(available);
		};
		waiters.add(settle);
		const onAbort = () => settle(false);
		signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => settle(false), timeoutMs);
		timer.unref?.();
		return promise;
	}

	protected async setSelector(
		sessionId: string,
		category: string,
		value: string,
		signal?: AbortSignal,
	): Promise<boolean> {
		const selector = this.sessions.get(sessionId)?.configOptions?.find(
			option => option.type === "select" && (option.category === category || option.id === category),
		);
		if (!selector) return false;
		if (selector.currentValue === value) return true;
		const response = await this.withAbort(
			this.withDeadline(
				this.connection.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: selector.id, value }),
				this.operationTimeoutMs,
				"session/set_config_option",
			),
			signal,
		);
		const state = this.updateSessionState(sessionId, response);
		const updated = state.configOptions?.find(option => option.id === selector.id);
		if (!updated || updated.type !== "select" || updated.currentValue !== value) {
			throw new AntigravityAcpError("protocol", `Antigravity did not confirm the requested ${category} selection`);
		}
		return true;
	}

	private async withAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
		// The operation has already started. Observe it before any cancellation
		// branch closes the transport, even when we will not await its result.
		void promise.catch(() => undefined);
		if (!signal) return promise;
		if (signal.aborted) {
			await this.close();
			throw abortError();
		}
		return new Promise<T>((resolve, reject) => {
			const abort = () => {
				void this.close().catch(() => undefined);
				reject(abortError());
			};
			signal.addEventListener("abort", abort, { once: true });
			promise.then(
				(value) => {
					signal.removeEventListener("abort", abort);
					resolve(value);
				},
				(error: unknown) => {
					signal.removeEventListener("abort", abort);
					reject(classifyError(error));
				},
			);
		});
	}

	private async withProgressWatchdog(request: PromptRequest): Promise<PromptResponse> {
		if (this.watchdogs.has(request.sessionId)) {
			throw new AntigravityAcpError("invalid_input", "An ACP prompt is already running for this session");
		}
		let rejectStall!: (error: Error) => void;
		const stalled = new Promise<never>((_resolve, reject) => { rejectStall = reject; });
		const watchdog = new PromptWatchdog(this.promptIdleTimeoutMs, this.promptWorkIdleTimeoutMs, (busy, ms) => {
			rejectStall(new AntigravityAcpError("timeout",
				`Antigravity ACP session/prompt timed out: no ${busy ? "tool/permission " : ""}progress for ${ms}ms`));
			void this.close().catch(() => undefined);
		});
		this.watchdogs.set(request.sessionId, watchdog);
		const exhaustion = new ResourceExhaustionTracker((message) => {
			rejectStall(new AntigravityAcpError("quota", message));
			void this.close().catch(() => undefined);
		});
		this.exhaustion.set(request.sessionId, exhaustion);
		const unsubscribeStderr = this.process.onStderrLine?.((line) => exhaustion.noteStderrLine(line));
		let running = Promise.withResolvers<boolean>();
		this.runningPrompts.set(request.sessionId, running.promise);
		watchdog.arm();
		try {
			let response = await Promise.race([
				this.connection.agent.request(methods.agent.session.prompt, request).catch((error: unknown) => { throw classifyError(error); }),
				this.protocolFailure, this.processFailure, stalled,
			]);
			// A steer settled the prompt above; the turn continues under it, and
			// a later steer waits for this one to settle in turn.
			for (let steer = this.steers.get(request.sessionId); steer; steer = this.steers.get(request.sessionId)) {
				this.steers.delete(request.sessionId);
				const settled = running;
				running = Promise.withResolvers<boolean>();
				this.runningPrompts.set(request.sessionId, running.promise);
				settled.resolve(true);
				const next = await Promise.race([steer, this.protocolFailure, this.processFailure, stalled]);
				response = mergeSteeredResponse(response, next);
			}
			return response;
		} finally {
			running.resolve(false);
			this.runningPrompts.delete(request.sessionId);
			this.steers.delete(request.sessionId);
			this.steerQueues.delete(request.sessionId);
			unsubscribeStderr?.();
			exhaustion.dispose();
			this.exhaustion.delete(request.sessionId);
			watchdog.dispose();
			this.watchdogs.delete(request.sessionId);
		}
	}

	private async withDeadline<T>(promise: Promise<T>, timeoutMs: number, phase: string, closeOnTimeout = true): Promise<T> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				promise.catch((error: unknown) => {
					throw classifyError(error);
				}),
				this.protocolFailure,
				this.processFailure,
				new Promise<never>((_resolve, reject) => {
					timer = setTimeout(() => {
						if (closeOnTimeout) void this.close().catch(() => undefined);
						reject(new AcpOperationTimeoutError(phase, timeoutMs, this.process?.stderrTail ?? ""));
					}, timeoutMs);
					timer.unref?.();
				}),
			]);
		} finally {
			if (timer) clearTimeout(timer);
		}
	}
}

function mergeSteeredResponse(earlier: PromptResponse, later: PromptResponse): PromptResponse {
	if (!earlier.usage) return later;
	if (!later.usage) return { ...later, usage: earlier.usage };
	const sum = (a?: number | null, b?: number | null) => a == null && b == null ? undefined : (a ?? 0) + (b ?? 0);
	const usage = {
		...earlier.usage,
		...later.usage,
		...(sum(earlier.usage.inputTokens, later.usage.inputTokens) !== undefined
			? { inputTokens: sum(earlier.usage.inputTokens, later.usage.inputTokens)! } : {}),
		...(sum(earlier.usage.outputTokens, later.usage.outputTokens) !== undefined
			? { outputTokens: sum(earlier.usage.outputTokens, later.usage.outputTokens)! } : {}),
		...(sum(earlier.usage.cachedReadTokens, later.usage.cachedReadTokens) !== undefined
			? { cachedReadTokens: sum(earlier.usage.cachedReadTokens, later.usage.cachedReadTokens)! } : {}),
		...(sum(earlier.usage.cachedWriteTokens, later.usage.cachedWriteTokens) !== undefined
			? { cachedWriteTokens: sum(earlier.usage.cachedWriteTokens, later.usage.cachedWriteTokens)! } : {}),
		...(sum(earlier.usage.thoughtTokens, later.usage.thoughtTokens) !== undefined
			? { thoughtTokens: sum(earlier.usage.thoughtTokens, later.usage.thoughtTokens)! } : {}),
		...(sum(earlier.usage.totalTokens, later.usage.totalTokens) !== undefined
			? { totalTokens: sum(earlier.usage.totalTokens, later.usage.totalTokens)! } : {}),
	};
	return { ...later, usage };
}

function classifyError(error: unknown): Error {
	if (error instanceof AntigravityAcpError) return error;
	const structured =
		error instanceof RequestError
			? error
			: error &&
				  typeof error === "object" &&
				  typeof (error as { code?: unknown }).code === "number" &&
				  typeof (error as { message?: unknown }).message === "string"
				? (error as { code: number; message: string; data?: unknown })
				: undefined;
	if (structured) {
		const detail = structuredErrorDetail(structured.data);
		const message = detail ? `${structured.message}: ${detail}` : structured.message;
		if (structured.code === -32000) {
			return new AntigravityAcpError("auth", `Antigravity authentication required: ${message}`, {
				cause: error,
			});
		}
		return new AntigravityAcpError("protocol", `Antigravity ACP error ${structured.code}: ${message}`, {
			cause: error,
		});
	}
	return error instanceof Error ? error : new Error(String(error));
}

function structuredErrorDetail(data: unknown): string | undefined {
	if (!data || typeof data !== "object") return undefined;
	const record = data as { details?: unknown; message?: unknown };
	const detail = record.details ?? record.message;
	return typeof detail === "string" && detail.trim() ? redact(detail.trim()) : undefined;
}
