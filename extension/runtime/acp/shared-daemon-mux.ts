import { SHARED_DAEMON_STDERR_PREFIX } from "./shared-daemon-protocol.ts";

type JsonRpcId = string | number;

interface RpcEnvelope {
	jsonrpc?: string;
	id?: JsonRpcId | null;
	method?: string;
	params?: Record<string, unknown>;
	result?: unknown;
	error?: unknown;
	[key: string]: unknown;
}

export interface MuxClientPeer {
	send(line: string): boolean;
	close(): void;
}

interface MuxClientState {
	readonly id: number;
	readonly peer: MuxClientPeer;
	closed: boolean;
	readonly activePrompts: Map<string, number>;
	readonly stderrSideChannel: boolean;
	nextServerReqId: number;
}

// The same client can reattach a parked session while an earlier close
// response is still outstanding. Object identity distinguishes those loads.
interface SessionOwner {
	readonly client: MuxClientState;
}

interface PendingClientRequest {
	client: MuxClientState | null;
	origId: JsonRpcId;
	method: string;
	reqSessionId: string;
	prebound: boolean;
	prevOwner: SessionOwner | undefined;
	owner?: SessionOwner;
	earlyCompactions?: Map<string, string>;
}

interface PendingServerRequest {
	origServerId: JsonRpcId;
	method: string;
}

interface InitWaiter {
	client: MuxClientState;
	origId: JsonRpcId;
}

export interface AcpMuxOptions {
	writeUpstream: (line: string) => boolean;
	idleTimeoutMs?: number;
	onIdle?: () => void;
	now?: () => number;
}

export interface AcpMuxStats {
	clients: number;
	sessions: number;
	initialized: boolean;
	uptimeSec: number;
}

function isJsonRpcId(value: unknown): value is JsonRpcId {
	return (typeof value === "string" && value.length > 0) || (typeof value === "number" && Number.isFinite(value));
}

function canonicalIdKey(id: JsonRpcId): string {
	return JSON.stringify(id);
}

function extractSessionId(record: unknown): string {
	if (!record || typeof record !== "object" || Array.isArray(record)) return "";
	const sid = (record as Record<string, unknown>).sessionId;
	return typeof sid === "string" ? sid : "";
}

function parseEnvelope(rawLine: string): RpcEnvelope | undefined {
	const trimmed = rawLine.trim();
	if (!trimmed.startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		return parsed as RpcEnvelope;
	} catch {
		return undefined;
	}
}

function buildResultResponse(id: JsonRpcId, result: unknown): string {
	return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function buildErrorResponse(id: JsonRpcId, code: number, message: string): string {
	return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function buildOrphanServerResponse(origServerId: JsonRpcId, method: string): string {
	if (method === "session/request_permission") {
		return buildResultResponse(origServerId, { outcome: { outcome: "cancelled" } });
	}
	return buildErrorResponse(origServerId, -32000, "No active client for session");
}

/**
 * Pure JSON-RPC 2.0 ACP multiplexer mapping N independent clients onto one
 * upstream ACP stdio server process.
 *
 * Guarantees:
 * - `initialize` is sent once and its result is cached/coalesced across clients.
 * - Client JSON-RPC IDs are remapped to monotonic upstream integer IDs.
 * - `session/new` and `session/fork` bind returned `sessionId` to the caller.
 * - `session/load` and `session/resume` pre-bind `sessionId` before forwarding
 *   so replayed `session/update` notifications reach the caller before the RPC
 *   response arrives, rolling back on RPC error.
 * - `session/update` and server-initiated requests (`session/request_permission`)
 *   route strictly by `params.sessionId` and never cross client boundaries.
 * - Client disconnects cancel pending server requests, send `session/cancel`
 *   for active prompts, and send detached `session/close` for owned sessions.
 */
export class AcpMuxServer {
	private readonly writeUpstream: (line: string) => boolean;
	private readonly idleTimeoutMs: number;
	private readonly onIdle?: () => void;
	private readonly now: () => number;
	private readonly startedAt: number;

	private closed = false;
	private nextClientId = 0;
	private nextUpId = 0;
	private readonly clients = new Map<number, MuxClientState>();
	private readonly pendingClientReqs = new Map<string, PendingClientRequest>();
	private readonly sessionOwner = new Map<string, SessionOwner>();
	private readonly pendingServerReqs = new Map<string, PendingServerRequest>();

	private initInFlight = false;
	private initDone = false;
	private initResult: unknown;
	private initWaiters: InitWaiter[] = [];
	private idleTimer?: NodeJS.Timeout;

	constructor(options: AcpMuxOptions) {
		this.writeUpstream = options.writeUpstream;
		this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
		this.onIdle = options.onIdle;
		this.now = options.now ?? (() => Date.now());
		this.startedAt = this.now();
		if (this.idleTimeoutMs > 0) this.armIdleTimer();
	}

	stats(): AcpMuxStats {
		return {
			clients: this.clients.size,
			sessions: this.sessionOwner.size,
			initialized: this.initDone,
			uptimeSec: Math.max(0, Math.floor((this.now() - this.startedAt) / 1000)),
		};
	}

	attachClient(peer: MuxClientPeer, options: { stderrSideChannel?: boolean } = {}): number {
		if (this.closed) {
			peer.close();
			return -1;
		}
		this.disarmIdleTimer();
		const id = ++this.nextClientId;
		this.clients.set(id, {
			id,
			peer,
			closed: false,
			activePrompts: new Map(),
			stderrSideChannel: options.stderrSideChannel === true,
			nextServerReqId: 1,
		});
		return id;
	}

	broadcastStderrLine(line: string): void {
		if (this.closed) return;
		const outbound = `${SHARED_DAEMON_STDERR_PREFIX}${JSON.stringify(line)}`;
		for (const client of [...this.clients.values()]) {
			if (client.closed || !client.stderrSideChannel) continue;
			let prompting = false;
			for (const count of client.activePrompts.values()) {
				if (count > 0) {
					prompting = true;
					break;
				}
			}
			if (prompting) this.sendToClient(client, outbound);
		}
	}

	disconnectClient(clientId: number): void {
		const client = this.clients.get(clientId);
		if (!client) return;
		client.closed = true;
		this.clients.delete(clientId);
		client.peer.close();

		if (this.initWaiters.length > 0) {
			this.initWaiters = this.initWaiters.filter((waiter) => waiter.client !== client);
		}

		// Cancel any outstanding server-initiated requests waiting on this client.
		const orphanResponses: string[] = [];
		const prefix = `${client.id}:`;
		for (const [key, pending] of this.pendingServerReqs) {
			if (key.startsWith(prefix)) {
				orphanResponses.push(buildOrphanServerResponse(pending.origServerId, pending.method));
				this.pendingServerReqs.delete(key);
			}
		}

		const sessionsToCancel: string[] = [];
		const sessionsToClose: string[] = [];
		for (const [sessionId, owner] of this.sessionOwner) {
			if (owner.client !== client) continue;
			this.sessionOwner.delete(sessionId);
			sessionsToClose.push(sessionId);
			if ((client.activePrompts.get(sessionId) ?? 0) > 0) {
				sessionsToCancel.push(sessionId);
			}
		}

		for (const req of this.pendingClientReqs.values()) {
			if (req.client === client) req.client = null;
			if (req.prevOwner?.client === client) req.prevOwner = undefined;
			if (req.owner?.client === client) req.owner = undefined;
		}

		if (!this.closed) {
			for (const line of orphanResponses) this.writeUpstream(line);
			for (const sessionId of sessionsToCancel) {
				this.writeUpstream(JSON.stringify({
					jsonrpc: "2.0",
					method: "session/cancel",
					params: { sessionId },
				}));
			}
			for (const sessionId of sessionsToClose) {
				this.sendDetachedCloseSession(sessionId);
			}
			if (this.clients.size === 0 && this.idleTimeoutMs > 0) {
				this.armIdleTimer();
			}
		}
	}

	handleClientLine(clientId: number, rawLine: string): void {
		if (this.closed) return;
		const client = this.clients.get(clientId);
		if (!client || client.closed) return;
		const env = parseEnvelope(rawLine);
		if (!env) return;

		const hasId = isJsonRpcId(env.id);
		const hasMethod = typeof env.method === "string" && env.method.length > 0;

		// Case 1: Client response to a server-initiated request (e.g. permission).
		if (hasId && !hasMethod) {
			const key = `${client.id}:${canonicalIdKey(env.id!)}`;
			const pending = this.pendingServerReqs.get(key);
			if (!pending) return;
			this.pendingServerReqs.delete(key);
			env.id = pending.origServerId;
			this.writeUpstream(JSON.stringify(env));
			return;
		}

		// Case 2: Client notification (e.g. session/cancel).
		if (!hasId && hasMethod) {
			if (env.method === "session/cancel") {
				const sessionId = extractSessionId(env.params);
				if (!sessionId || this.sessionOwner.get(sessionId)?.client !== client) {
					return;
				}
			}
			this.writeUpstream(JSON.stringify(env));
			return;
		}

		// Case 3: Client request (hasId && hasMethod).
		if (!hasId || !hasMethod) return;
		const origId = env.id!;
		const method = env.method!;

		if (method === "initialize") {
			this.handleInitializeRequest(client, origId, env);
			return;
		}

		const reqSessionId = extractSessionId(env.params);
		const isAttachMethod = method === "session/load" || method === "session/resume";
		if (reqSessionId) {
			const currentOwner = this.sessionOwner.get(reqSessionId)?.client;
			if (currentOwner && currentOwner !== client && !currentOwner.closed) {
				this.sendToClient(client, buildErrorResponse(origId, -32001, "ACP session is active in another client"));
				return;
			}
		}

		const upId = ++this.nextUpId;
		const upKey = String(upId);
		const pending: PendingClientRequest = {
			client,
			origId,
			method,
			reqSessionId,
			prebound: false,
			prevOwner: undefined,
		};

		if (isAttachMethod && reqSessionId) {
			pending.prebound = true;
			pending.prevOwner = this.sessionOwner.get(reqSessionId);
			pending.owner = { client };
			this.sessionOwner.set(reqSessionId, pending.owner);
		} else if (method === "session/close") {
			pending.owner = this.sessionOwner.get(reqSessionId);
		}
		if (method === "session/prompt" && reqSessionId) {
			client.activePrompts.set(reqSessionId, (client.activePrompts.get(reqSessionId) ?? 0) + 1);
		}

		this.pendingClientReqs.set(upKey, pending);
		env.id = upId;
		if (!this.writeUpstream(JSON.stringify(env))) {
			this.pendingClientReqs.delete(upKey);
			if (pending.prebound && reqSessionId) {
				if (pending.prevOwner && !pending.prevOwner.client.closed) this.sessionOwner.set(reqSessionId, pending.prevOwner);
				else this.sessionOwner.delete(reqSessionId);
			}
			if (method === "session/prompt" && reqSessionId) {
				this.decrementPromptCount(client, reqSessionId);
			}
			this.disconnectClient(client.id);
		}
	}

	handleUpstreamLine(rawLine: string): void {
		if (this.closed) return;
		const env = parseEnvelope(rawLine);
		if (!env) return;

		const hasId = isJsonRpcId(env.id);
		const hasMethod = typeof env.method === "string" && env.method.length > 0;

		// Case 1: Upstream response to a client (or detached) request.
		if (hasId && !hasMethod) {
			if (typeof env.id !== "number") return;
			const upKey = String(env.id);
			const pending = this.pendingClientReqs.get(upKey);
			if (!pending) return;
			this.pendingClientReqs.delete(upKey);

			if (pending.method === "initialize") {
				this.handleInitializeResponse(env);
				return;
			}

			const hasError = env.error !== undefined && env.error !== null;
			const client = pending.client;

			if (pending.method === "session/prompt" && pending.reqSessionId && client) {
				this.decrementPromptCount(client, pending.reqSessionId);
			}

			if ((pending.method === "session/new" || pending.method === "session/fork") && !hasError) {
				const createdId = extractSessionId(env.result);
				if (createdId) {
					if (client && !client.closed) {
						if (this.sessionOwner.has(createdId)) {
							this.sendToClient(client, buildErrorResponse(pending.origId, -32001, "Conflicting ACP session identity"));
							return;
						}
						this.sessionOwner.set(createdId, { client });
						const early = pending.earlyCompactions?.get(createdId);
						if (early) this.sendToClient(client, early);
					} else if (!this.sessionOwner.has(createdId)) {
						this.sendDetachedCloseSession(createdId);
					}
				}
			}

			if (pending.prebound && pending.reqSessionId) {
				if (hasError) {
					if (pending.owner && this.sessionOwner.get(pending.reqSessionId) === pending.owner) {
						if (pending.prevOwner && !pending.prevOwner.client.closed) this.sessionOwner.set(pending.reqSessionId, pending.prevOwner);
						else this.sessionOwner.delete(pending.reqSessionId);
					}
				} else if (!client || client.closed) {
					if (!this.sessionOwner.has(pending.reqSessionId)) {
						this.sendDetachedCloseSession(pending.reqSessionId);
					}
				}
			}
			if (pending.method === "session/close" && !hasError && pending.reqSessionId) {
				if (pending.owner && this.sessionOwner.get(pending.reqSessionId) === pending.owner) {
					this.sessionOwner.delete(pending.reqSessionId);
				}
			}

			if (!client || client.closed) return;
			env.id = pending.origId;
			this.sendToClient(client, JSON.stringify(env));
			return;
		}

		// Case 2: Server-initiated request (e.g. session/request_permission).
		if (hasId && hasMethod) {
			const origServerId = env.id!;
			const method = env.method!;
			const sessionId = extractSessionId(env.params);
			const owner = sessionId ? this.sessionOwner.get(sessionId)?.client : undefined;
			if (!owner || owner.closed) {
				this.writeUpstream(buildOrphanServerResponse(origServerId, method));
				return;
			}
			const clientSrvId = owner.nextServerReqId++;
			const key = `${owner.id}:${canonicalIdKey(clientSrvId)}`;
			this.pendingServerReqs.set(key, { origServerId, method });
			env.id = clientSrvId;
			if (!this.sendToClient(owner, JSON.stringify(env))) {
				if (this.pendingServerReqs.delete(key)) {
					this.writeUpstream(buildOrphanServerResponse(origServerId, method));
				}
			}
			return;
		}

		// Case 3: Upstream notification (e.g. session/update).
		if (!hasId && hasMethod) {
			const sessionId = extractSessionId(env.params);
			if (sessionId) {
				const owner = this.sessionOwner.get(sessionId)?.client;
				if (owner && !owner.closed) {
					this.sendToClient(owner, JSON.stringify(env));
				} else if (env.method === "session/update") {
					// agy may compact a new child before returning its ID. Never
					// broadcast an unowned event; deliver only to its proven owner.
					const update = env.params?.update as { sessionUpdate?: string; status?: string } | undefined;
					if (update?.sessionUpdate === "compaction_update" && update.status === "completed") {
						for (const req of this.pendingClientReqs.values()) {
							if (!req.client || (req.method !== "session/fork" && req.method !== "session/new")) continue;
							(req.earlyCompactions ??= new Map()).set(sessionId, rawLine);
						}
					}
				}
				return;
			}
			// Session-less notifications (if any exist) fan out to connected clients.
			const line = JSON.stringify(env);
			for (const client of [...this.clients.values()]) {
				if (!client.closed) this.sendToClient(client, line);
			}
		}
	}

	shutdown(): void {
		if (this.closed) return;
		this.closed = true;
		this.disarmIdleTimer();
		const waiters = this.initWaiters.splice(0);
		for (const waiter of waiters) {
			if (!waiter.client.closed) {
				waiter.client.peer.send(buildErrorResponse(waiter.origId, -32000, "Shared ACP daemon shut down"));
			}
		}
		const peers = [...this.clients.values()];
		this.clients.clear();
		this.sessionOwner.clear();
		this.pendingClientReqs.clear();
		this.pendingServerReqs.clear();
		for (const client of peers) {
			client.closed = true;
			client.peer.close();
		}
	}

	private handleInitializeRequest(client: MuxClientState, origId: JsonRpcId, env: RpcEnvelope): void {
		if (this.initDone) {
			this.sendToClient(client, buildResultResponse(origId, this.initResult));
			return;
		}
		this.initWaiters.push({ client, origId });
		if (this.initInFlight) return;

		this.initInFlight = true;
		const upId = ++this.nextUpId;
		const upKey = String(upId);
		this.pendingClientReqs.set(upKey, {
			client: null,
			origId: upId,
			method: "initialize",
			reqSessionId: "",
			prebound: false,
			prevOwner: undefined,
		});
		env.id = upId;
		if (!this.writeUpstream(JSON.stringify(env))) {
			this.pendingClientReqs.delete(upKey);
			this.failInitWaiters(-32603, "Failed to forward initialize request to upstream ACP server");
		}
	}

	private handleInitializeResponse(env: RpcEnvelope): void {
		this.initInFlight = false;
		const waiters = this.initWaiters.splice(0);
		const hasError = env.error !== undefined && env.error !== null;
		if (hasError) {
			for (const waiter of waiters) {
				if (waiter.client.closed) continue;
				this.sendToClient(waiter.client, JSON.stringify({ jsonrpc: "2.0", id: waiter.origId, error: env.error }));
			}
			return;
		}
		this.initResult = env.result;
		this.initDone = true;
		for (const waiter of waiters) {
			if (waiter.client.closed) continue;
			this.sendToClient(waiter.client, buildResultResponse(waiter.origId, this.initResult));
		}
	}

	private failInitWaiters(code: number, message: string): void {
		this.initInFlight = false;
		const waiters = this.initWaiters.splice(0);
		for (const waiter of waiters) {
			if (!waiter.client.closed) {
				this.sendToClient(waiter.client, buildErrorResponse(waiter.origId, code, message));
			}
		}
	}

	private sendDetachedCloseSession(sessionId: string): void {
		if (this.closed) return;
		const upId = ++this.nextUpId;
		const upKey = String(upId);
		this.pendingClientReqs.set(upKey, {
			client: null,
			origId: upId,
			method: "session/close",
			reqSessionId: sessionId,
			prebound: false,
			prevOwner: undefined,
		});
		if (!this.writeUpstream(JSON.stringify({
			jsonrpc: "2.0",
			id: upId,
			method: "session/close",
			params: { sessionId },
		}))) {
			this.pendingClientReqs.delete(upKey);
		}
	}

	private decrementPromptCount(client: MuxClientState, sessionId: string): void {
		const next = (client.activePrompts.get(sessionId) ?? 0) - 1;
		if (next <= 0) client.activePrompts.delete(sessionId);
		else client.activePrompts.set(sessionId, next);
	}

	private sendToClient(client: MuxClientState, line: string): boolean {
		if (client.closed) return false;
		if (!client.peer.send(line)) {
			this.disconnectClient(client.id);
			return false;
		}
		return true;
	}

	private armIdleTimer(): void {
		this.disarmIdleTimer();
		if (this.closed || this.idleTimeoutMs <= 0) return;
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (!this.closed && this.clients.size === 0) {
				this.onIdle?.();
			}
		}, this.idleTimeoutMs);
		this.idleTimer.unref?.();
	}

	private disarmIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}
}
