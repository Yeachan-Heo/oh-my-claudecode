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
const DEFAULT_AGENTS = {
    claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], envAllow: [] },
    codex: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], envAllow: [] },
    gemini: { command: 'npx', args: ['-y', '@google/gemini-cli', '--acp'], envAllow: [] },
    opencode: { command: 'npx', args: ['-y', 'opencode-ai', 'acp'], envAllow: [] },
};
const POLICIES = ['approve-reads', 'deny', 'approve-all', 'ask'];
/** The capability is off unless OMC_ACP is exactly "1". */
export function isAcpEnabled(env = process.env) {
    return env.OMC_ACP === '1';
}
export function assertAcpEnabled(env = process.env) {
    if (!isAcpEnabled(env)) {
        throw new AcpError('ACP_DISABLED', 'ACP is off. Set OMC_ACP=1 to use omc acp.');
    }
}
export function loadAcpConfig(cwd) {
    const file = join(getOmcRoot(cwd), 'config.json');
    let acp = {};
    if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        acp = parsed.acp ?? {};
    }
    const userAgents = {};
    for (const [alias, entry] of Object.entries((acp.agents ?? {}))) {
        if (typeof entry?.command !== 'string' || entry.command === '') {
            throw new AcpError('ACP_CONFIG_INVALID', `acp.agents.${alias}.command must be a non-empty string`);
        }
        userAgents[alias] = { command: entry.command, args: entry.args ?? [], envAllow: entry.envAllow ?? [] };
    }
    const permissions = (acp.permissions ?? 'approve-reads');
    if (!POLICIES.includes(permissions)) {
        throw new AcpError('ACP_CONFIG_INVALID', `acp.permissions must be one of ${POLICIES.join(', ')}`);
    }
    const nonInteractive = acp.nonInteractivePermissions;
    return {
        agents: { ...DEFAULT_AGENTS, ...userAgents },
        permissions,
        ...(nonInteractive === 'deny' ? { nonInteractivePermissions: 'deny' } : {}),
    };
}
export function resolveAgentSpec(config, alias) {
    const spec = config.agents[alias];
    if (!spec) {
        throw new AcpError('ACP_UNKNOWN_AGENT', `ACP_UNKNOWN_AGENT: Unknown ACP agent alias "${alias}" (set it under acp.agents in .omc/config.json)`);
    }
    return spec;
}
