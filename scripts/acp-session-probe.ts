// Live diagnostics can target an installed adapter or a different checkout.
// Observe the SDK boundary after the adapter has finished routing the request.
const sessionMethods = {
  newSession: "session/new",
  loadSession: "session/load",
  resumeSession: "session/resume",
  prompt: "session/prompt",
} as const;

export type SessionMethod = typeof sessionMethods[keyof typeof sessionMethods];
export interface WireParams {
  sessionId?: string;
  _meta?: { antigravity?: { systemPrompt?: { append?: string }; eagerMcpServers?: string[]; enabledTools?: string[]; disabledTools?: string[] } };
  prompt?: unknown;
}

export function observeSessionRequests(connection: object, observe: (method: SessionMethod, params: WireParams) => void) {
  const sdk = Reflect.get(connection, "connection");
  if (sdk.agent) {
    const methods = Object.values(sessionMethods);
    const send = sdk.agent.request.bind(sdk.agent);
    sdk.agent.request = (method: string, params: WireParams, ...rest: unknown[]) => {
      const sessionMethod = methods.find(name => name === method);
      if (sessionMethod) observe(sessionMethod, params);
      return send(method, params, ...rest);
    };
    return;
  }
  // SDK 1.x targets expose a separate public method for each operation.
  for (const [key, method] of Object.entries(sessionMethods)) {
    const send = sdk[key].bind(sdk);
    sdk[key] = (params: WireParams, ...rest: unknown[]) => {
      observe(method, params);
      return send(params, ...rest);
    };
  }
}
