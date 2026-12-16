import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isMissingFileError } from "../fs-atomic.ts";
import { resolveAntigravityAcpDirectory } from "./acp/antigravity.ts";
import type { DirectCommand, RuntimeLaunchPlan } from "./launch.ts";

export const OMP_ACP_BRIDGE_AGENT = "omp-acp-bridge";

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
  let current: string | undefined;
  try {
    current = fs.readFileSync(file, "utf8");
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
  if (current !== BRIDGE_AGENT_DEFINITION) {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, BRIDGE_AGENT_DEFINITION, { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }
  return OMP_ACP_BRIDGE_AGENT;
}

export function withBridgeAgent(
  plan: RuntimeLaunchPlan,
  target: DirectCommand,
  nativeTools: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): DirectCommand {
  if (plan.source !== "cli" || nativeTools !== "disabled" || target.args.includes("--agent")) return target;
  return { command: target.command, args: [...target.args, "--agent", ensureBridgeAgent(env)] };
}
