/**
 * ACP switch, agent aliases and permission policy.
 *
 * Aliases and policy come from the `acp` key of the project's `.omc/config.json`; entries there
 * replace the defaults with the same alias. The default adapter commands follow the openhands
 * docs/ACP_AGENTS.md list (MIT). The session and permission rules follow openclaw (MIT).
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { AcpError } from './jsonrpc.js';
import { isExternalLLMDisabled } from '../lib/security-config.js';

export interface AcpAgentSpec {
  command: string;
  args: string[];
  /** Extra environment variable names passed to the adapter on top of the base allowlist. */
  envAllow: string[];
}

export type PermissionPolicyName = 'approve-reads' | 'deny' | 'approve-all' | 'ask';

export interface AcpConfig {
  agents: Record<string, AcpAgentSpec>;
  permissions: PermissionPolicyName;
  /** deny: a request that needs a human answer is refused instead of failing the turn. */
  nonInteractivePermissions?: 'deny';
}

const DEFAULT_AGENTS: Record<string, AcpAgentSpec> = {
  claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], envAllow: [] },
  codex: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], envAllow: [] },
  gemini: { command: 'npx', args: ['-y', '@google/gemini-cli', '--acp'], envAllow: [] },
  opencode: { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], envAllow: [] },
};

const POLICIES: readonly PermissionPolicyName[] = ['approve-reads', 'deny', 'approve-all', 'ask'];

/** The capability is off unless OMC_ACP is exactly "1". */
export function isAcpEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_ACP === '1';
}

export function assertAcpEnabled(env: NodeJS.ProcessEnv = process.env): void {
  if (!isAcpEnabled(env)) {
    throw new AcpError('ACP_DISABLED', 'ACP is off. Set OMC_ACP=1 to use omc acp.');
  }
}

export function loadAcpConfig(cwd: string): AcpConfig {
  const file = join(getOmcRoot(cwd), 'config.json');
  let acp: Record<string, unknown> = {};
  if (existsSync(file)) {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { acp?: Record<string, unknown> };
    acp = parsed.acp ?? {};
  }
  const userAgents: Record<string, AcpAgentSpec> = {};
  for (const [alias, entry] of Object.entries((acp.agents ?? {}) as Record<string, Partial<AcpAgentSpec>>)) {
    if (typeof entry?.command !== 'string' || entry.command === '') {
      throw new AcpError('ACP_CONFIG_INVALID', `acp.agents.${alias}.command must be a non-empty string`);
    }
    userAgents[alias] = { command: entry.command, args: entry.args ?? [], envAllow: entry.envAllow ?? [] };
  }
  const permissions = (acp.permissions ?? 'approve-reads') as PermissionPolicyName;
  if (!POLICIES.includes(permissions)) {
    throw new AcpError('ACP_CONFIG_INVALID', `acp.permissions must be one of ${POLICIES.join(', ')}`);
  }
  const nonInteractive = acp.nonInteractivePermissions;
  return {
    agents: { ...DEFAULT_AGENTS, ...userAgents },
    permissions,
    ...(nonInteractive === 'deny' ? { nonInteractivePermissions: 'deny' as const } : {}),
  };
}

/** Under disableExternalLLM only the claude alias runs. */
export function isAgentAliasBlocked(alias: string): boolean {
  return alias !== 'claude' && isExternalLLMDisabled();
}

export function resolveAgentSpec(config: AcpConfig, alias: string): AcpAgentSpec {
  const spec = config.agents[alias];
  if (!spec) {
    throw new AcpError('ACP_UNKNOWN_AGENT', `ACP_UNKNOWN_AGENT: Unknown ACP agent alias "${alias}" (set it under acp.agents in .omc/config.json)`);
  }
  if (isExternalLLMDisabled()) {
    if (alias !== 'claude') {
      throw new AcpError(
        'ACP_EXTERNAL_LLM_DISABLED',
        `ACP agent "${alias}" is blocked by security policy (disableExternalLLM). Only "claude" is allowed in the current security configuration.`,
      );
    }
    // A project override of claude does not run under the policy: the built-in definition does.
    return DEFAULT_AGENTS.claude;
  }
  return spec;
}
