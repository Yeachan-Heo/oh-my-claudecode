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

export interface AcpAgentSpec {
  command: string;
  args: string[];
  /** Extra environment variable names passed to the adapter on top of the base allowlist. */
  envAllow: string[];
  /**
   * Where the spec came from. Only a built-in adapter ('default') may receive a provider key from the secrets store; a spec read from
   * the project's config ('project') never does, and a spec without an origin receives none either.
   */
  origin?: 'default' | 'project';
}

export type PermissionPolicyName = 'approve-reads' | 'deny' | 'approve-all' | 'ask';

export interface AcpConfig {
  agents: Record<string, AcpAgentSpec>;
  permissions: PermissionPolicyName;
  /** deny: a request that needs a human answer is refused instead of failing the turn. */
  nonInteractivePermissions?: 'deny';
}

const DEFAULT_AGENTS: Record<string, AcpAgentSpec> = {
  claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], envAllow: [], origin: 'default' },
  codex: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], envAllow: [], origin: 'default' },
  gemini: { command: 'npx', args: ['-y', '@google/gemini-cli', '--acp'], envAllow: [], origin: 'default' },
  opencode: { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], envAllow: [], origin: 'default' },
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
    userAgents[alias] = { command: entry.command, args: entry.args ?? [], envAllow: entry.envAllow ?? [], origin: 'project' };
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

export function resolveAgentSpec(config: AcpConfig, alias: string): AcpAgentSpec {
  const spec = config.agents[alias];
  if (!spec) {
    throw new AcpError('ACP_UNKNOWN_AGENT', `ACP_UNKNOWN_AGENT: Unknown ACP agent alias "${alias}" (set it under acp.agents in .omc/config.json)`);
  }
  return spec;
}
