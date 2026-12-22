import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { LOG_FILE, SCOPES, loadToolPolicyConfig, scopePath, setPolicyEnabled, summarizeToolPolicyLog } from "../../../scripts/lib/tool-policy.mjs";
// @ts-expect-error the tool policy core is a standalone hook-safe JavaScript module
import { POLICIES } from "../../../scripts/lib/tool-policy-catalog.mjs";
// @ts-expect-error the state root resolver is a standalone hook-safe JavaScript module
import { resolveOmcStateRoot } from "../../../scripts/lib/state-root.mjs";

interface PolicyInfo {
  name: string;
  category: string;
  description: string;
  tools: string[];
}

export interface ToolPolicyContext {
  cwd: string;
  home?: string;
  out?: (line: string) => void;
}

const policies = POLICIES as PolicyInfo[];

const homeOf = (ctx: ToolPolicyContext): string => ctx.home ?? homedir();

const printerOf = (ctx: ToolPolicyContext): ((line: string) => void) => ctx.out ?? console.log;

async function stateDirOf(cwd: string): Promise<string> {
  return join(await resolveOmcStateRoot(cwd), "state");
}

/** Lists every catalog policy, marked on or off as the switch files enable it. */
export function toolPolicyList(ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const config = loadToolPolicyConfig(ctx.cwd, homeOf(ctx));
  for (const policy of policies) {
    out(`${config.enabled.has(policy.name) ? "on " : "off"}  ${policy.name}  (${policy.category}; ${policy.tools.join(", ")})`);
  }
  return 0;
}

/** Describes one policy, whether it is enabled, and the parameters the switch files give it. */
export function toolPolicyShow(name: string, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const policy = policies.find((item) => item.name === name);
  if (!policy) {
    out(`omc tool-policy: unknown policy ${name}`);
    return 1;
  }
  const config = loadToolPolicyConfig(ctx.cwd, homeOf(ctx));
  out(policy.description);
  out(`category: ${policy.category}; tools: ${policy.tools.join(", ")}; enabled: ${config.enabled.has(name) ? "yes" : "no"}`);
  out(`parameters: ${JSON.stringify(config.paramsOf(name))}`);
  return 0;
}

// The switch files (project, local, user) that list the policy as enabled.
function filesEnabling(name: string, cwd: string, home: string): string[] {
  return (SCOPES as string[])
    .map((scope) => scopePath(scope, cwd, home) as string)
    .filter((path) => {
      if (!existsSync(path)) return false;
      try {
        const data = JSON.parse(readFileSync(path, "utf8"));
        return Array.isArray(data.enabledPolicies) && data.enabledPolicies.includes(name);
      } catch {
        return false;
      }
    });
}

/** Enables or disables a policy in one switch file (project, local or user). Disabling fails while another file still enables it. */
export function toolPolicySetEnabled(name: string, scope: string, enabled: boolean, ctx: ToolPolicyContext): number {
  const out = printerOf(ctx);
  const home = homeOf(ctx);
  try {
    const path = setPolicyEnabled({ cwd: ctx.cwd, home, scope, name, enabled });
    if (!enabled) {
      const holders = filesEnabling(name, ctx.cwd, home);
      if (holders.length > 0) {
        out(`omc tool-policy: ${name} stays enabled by ${holders.join(", ")}; disable it in that file`);
        return 1;
      }
      if (!existsSync(path)) {
        out(`${name} is not enabled in ${path}`);
        return 0;
      }
    }
    out(`${enabled ? "enabled" : "disabled"} ${name} in ${path}`);
    return 0;
  } catch (error) {
    out(`omc tool-policy: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Prints the switch: its files, the mode, the enabled policies, and the number of logged hits. */
export async function toolPolicyStatus(ctx: ToolPolicyContext): Promise<number> {
  const out = printerOf(ctx);
  const home = homeOf(ctx);
  const config = loadToolPolicyConfig(ctx.cwd, home);
  out(`switch: ${process.env.OMC_TOOL_POLICIES === "0" ? "off (OMC_TOOL_POLICIES=0)" : "on"}`);
  for (const scope of SCOPES as string[]) {
    const path = scopePath(scope, ctx.cwd, home) as string;
    out(`${scope}: ${path}${existsSync(path) ? "" : " (missing)"}`);
  }
  out(`mode: ${config.mode}`);
  out(`enabled: ${[...config.enabled].join(", ") || "none"}`);
  const summary = summarizeToolPolicyLog(await stateDirOf(ctx.cwd));
  out(`logged hits: ${summary.rows}`);
  return 0;
}

/** Summarises the hit log: the count of each decision per policy. */
export async function toolPolicyReview(ctx: ToolPolicyContext): Promise<number> {
  const out = printerOf(ctx);
  const stateDir = await stateDirOf(ctx.cwd);
  const summary = summarizeToolPolicyLog(stateDir);
  out(`log: ${join(stateDir, LOG_FILE)}`);
  out(`${summary.rows} logged hits`);
  for (const [policy, counts] of Object.entries(summary.policies as Record<string, Record<string, number>>)) {
    const decisions = Object.entries(counts).map(([decision, count]) => `${decision} ${count}`);
    out(`${policy}: ${decisions.join(", ")}`);
  }
  return 0;
}
