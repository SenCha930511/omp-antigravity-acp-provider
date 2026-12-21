import os from "node:os";
import path from "node:path";

export function resolveAdapterStateDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  // OMP sets this to the active named profile's agent directory during CLI
  // bootstrap; it also honors an explicit default-profile override.
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = configured ? configured === "~" ? home
    : configured.startsWith("~/") || configured.startsWith("~\\") ? path.join(home, configured.slice(2))
    : path.resolve(configured)
    : path.join(home, env.PI_CONFIG_DIR || ".omp", "agent");
  return path.join(agentDir, "antigravity-acp-provider");
}
