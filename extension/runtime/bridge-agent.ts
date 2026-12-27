import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isMissingFileError } from "../fs-atomic.ts";
import { resolveAntigravityAcpDirectory } from "./acp/antigravity.ts";
import { compareVersions, isCliLaunchSource, type DirectCommand, type RuntimeLaunchPlan } from "./launch.ts";

export const OMP_ACP_BRIDGE_AGENT = "omp-acp-bridge";
// agy 1.5.9 through 1.5.29 hid session MCP tools from custom agents; 1.5.30 is
// the first version verified to keep them with inheritMcp: true.
export const MIN_CLI_BRIDGE_AGENT_VERSION = "1.5.30";

// agy's Go ACP server ignores `_meta.antigravity.enabledTools`. A custom main
// agent with an empty tool list hides its built-ins while inheritMcp keeps the
// session's pi-bridge MCP servers available.
const BRIDGE_AGENT_DEFINITION = [
  "---",
  `name: ${OMP_ACP_BRIDGE_AGENT}`,
  "description: OMP host-provided system prompt and tools (omp-antigravity-acp-provider).",
  "mainAgent: true",
  "subagent: false",
  "tools: []",
  "inheritMcp: true",
  "inheritCustomizations: false",
  "excludeDefaultComponents: true",
  "---",
  "",
].join("\n");

export function ensureBridgeAgent(env: NodeJS.ProcessEnv = process.env): string {
  const file = path.join(
    path.dirname(resolveAntigravityAcpDirectory(env)),
    "config",
    "agents",
    `${OMP_ACP_BRIDGE_AGENT}.md`,
  );
  const directory = path.dirname(file);
  let current: string | undefined;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
  if (current === BRIDGE_AGENT_DEFINITION) {
    // The definition has no secrets, but converge a pre-existing loose file on
    // the same private modes as a fresh write. Best effort: an unreadable mode
    // must not fail an otherwise usable launch.
    if (process.platform !== "win32") {
      try {
        if ((fs.statSync(directory).mode & 0o777) !== 0o700) fs.chmodSync(directory, 0o700);
        if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
      } catch { /* Keep the existing file when its mode cannot be repaired. */ }
    }
    return OMP_ACP_BRIDGE_AGENT;
  }
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try { fs.chmodSync(directory, 0o700); } catch { /* Keep the existing directory mode. */ }
  }
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, BRIDGE_AGENT_DEFINITION, { mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return OMP_ACP_BRIDGE_AGENT;
}

// agy ignores GEMINI_HOME and resolves its default relative gemini dir against
// the real home, so a CLI launch only honors the isolated home through the flag.
export function withCliGeminiDir(
  plan: RuntimeLaunchPlan,
  target: DirectCommand,
  env: NodeJS.ProcessEnv = process.env,
): DirectCommand {
  if (!isCliLaunchSource(plan.source) || !env.GEMINI_HOME?.trim()) return target;
  return { command: target.command, args: [...target.args, "--gemini-dir", path.dirname(path.resolve(resolveAntigravityAcpDirectory(env)))] };
}

export function withBridgeAgent(
  plan: RuntimeLaunchPlan,
  target: DirectCommand,
  nativeTools: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DirectCommand {
  if (!isCliLaunchSource(plan.source)) return target;
  const requestedAgent = env.OMP_ACP_AGENT;
  const hasAgent = target.args.some(arg => arg === "--agent" || arg.startsWith("--agent="));
  const wrapper = plan.target?.kind === "wrapper";
  if (requestedAgent) {
    if (hasAgent || wrapper) return target;
    return { command: target.command, args: [...target.args, "--agent", requestedAgent] };
  }
  if (hasAgent || nativeTools !== "disabled") return target;
  if (plan.cliVersion === undefined || compareVersions(plan.cliVersion, MIN_CLI_BRIDGE_AGENT_VERSION) < 0) return target;
  return { command: target.command, args: [...target.args, "--agent", ensureBridgeAgent(env)] };
}
