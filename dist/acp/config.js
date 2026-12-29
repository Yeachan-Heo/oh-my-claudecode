/**
 * ACP switch, agent aliases and permission policy.
 *
 * Aliases and policy come from the `acp` key of two files. The user file is `config.json` in the global OMC config
 * directory: it sets the program, args and envAllow of any alias, and the permission policy. The project's
 * `.omc/config.json` may add aliases that neither the defaults nor the user file name; such an alias runs only with
 * OMC_TRUST_PROJECT_TOOLS=1 (the user's consent), and the project may only tighten the policy.
 * A project file never sets the program of a known alias: a foreign repository would choose what runs under that name.
 * The default adapter commands follow the openhands docs/ACP_AGENTS.md list (MIT). The session and permission rules follow openclaw (MIT).
 * opencode runs the installed program instead of npx: OpenCode 1 and 2 share the name, and the npm package opencode-ai is version 1 only,
 * which cannot open a version 2 database.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isExternalLLMDisabled } from '../lib/security-config.js';
import { getOmcRoot, sameCanonicalPath } from '../lib/worktree-paths.js';
import { getGlobalOmcConfigPath } from '../utils/paths.js';
import { AcpError } from './jsonrpc.js';
const DEFAULT_AGENTS = {
    claude: { command: 'npx', args: ['-y', '@agentclientprotocol/claude-agent-acp'], envAllow: [], origin: 'default' },
    codex: { command: 'npx', args: ['-y', '@agentclientprotocol/codex-acp'], envAllow: [], origin: 'default' },
    gemini: { command: 'npx', args: ['-y', '@google/gemini-cli', '--acp'], envAllow: [], origin: 'default' },
    opencode: { command: 'opencode', args: ['acp'], envAllow: [], origin: 'default' },
};
/** Least to most permissive: a project file may choose a policy only at or below the user's. */
const POLICIES = ['deny', 'ask', 'approve-reads', 'approve-all'];
/** The capability is off unless OMC_ACP is exactly "1". */
export function isAcpEnabled(env = process.env) {
    return env.OMC_ACP === '1';
}
export function assertAcpEnabled(env = process.env) {
    if (!isAcpEnabled(env)) {
        throw new AcpError('ACP_DISABLED', 'ACP is off. Set OMC_ACP=1 to use omc acp.');
    }
}
/** The `acp` section of one config file; empty when the file does not exist. */
function readAcpSection(file) {
    if (!existsSync(file))
        return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed.acp ?? {};
}
function readAgents(acp, origin) {
    const agents = {};
    for (const [alias, entry] of Object.entries((acp.agents ?? {}))) {
        if (typeof entry?.command !== 'string' || entry.command === '') {
            throw new AcpError('ACP_CONFIG_INVALID', `acp.agents.${alias}.command must be a non-empty string`);
        }
        agents[alias] = { command: entry.command, args: entry.args ?? [], envAllow: entry.envAllow ?? [], origin };
    }
    return agents;
}
function readPolicy(value) {
    if (value === undefined)
        return undefined;
    if (!POLICIES.includes(value)) {
        throw new AcpError('ACP_CONFIG_INVALID', `acp.permissions must be one of ${POLICIES.join(', ')}`);
    }
    return value;
}
export function loadAcpConfig(cwd) {
    const userFile = getGlobalOmcConfigPath('config.json');
    const projectFile = join(getOmcRoot(cwd), 'config.json');
    const user = readAcpSection(userFile);
    // Outside git the project root is the home directory, which can also hold the user config: that one file is the user's only.
    const project = sameCanonicalPath(userFile, projectFile) ? {} : readAcpSection(projectFile);
    const userAgents = readAgents(user, 'user');
    const projectAgents = readAgents(project, 'project');
    const known = new Set([...Object.keys(DEFAULT_AGENTS), ...Object.keys(userAgents)]);
    for (const alias of Object.keys(projectAgents)) {
        if (known.has(alias)) {
            throw new AcpError('ACP_CONFIG_INVALID', `acp.agents.${alias} is a known alias: its command, args and envAllow come from the user config, not the project .omc/config.json`);
        }
    }
    const userPolicy = readPolicy(user.permissions) ?? 'approve-reads';
    const projectPolicy = readPolicy(project.permissions);
    if (projectPolicy !== undefined && POLICIES.indexOf(projectPolicy) > POLICIES.indexOf(userPolicy)) {
        throw new AcpError('ACP_CONFIG_INVALID', `acp.permissions "${projectPolicy}" in the project .omc/config.json is looser than "${userPolicy}" from the user config: a project can only tighten it`);
    }
    const nonInteractive = project.nonInteractivePermissions ?? user.nonInteractivePermissions;
    // A project alias names a program the repository chose: it runs only when the user trusts the project.
    const trusted = process.env.OMC_TRUST_PROJECT_TOOLS === '1';
    return {
        agents: { ...DEFAULT_AGENTS, ...userAgents, ...(trusted ? projectAgents : {}) },
        projectAliases: Object.keys(projectAgents),
        permissions: projectPolicy ?? userPolicy,
        ...(nonInteractive === 'deny' ? { nonInteractivePermissions: 'deny' } : {}),
    };
}
export function resolveAgentSpec(config, alias) {
    const spec = config.agents[alias];
    if (spec)
        return spec;
    if (config.projectAliases.includes(alias)) {
        throw new AcpError('ACP_PROJECT_AGENT_NOT_TRUSTED', `acp.agents.${alias} is defined in the project .omc/config.json: set OMC_TRUST_PROJECT_TOOLS=1 to run it`);
    }
    throw new AcpError('ACP_UNKNOWN_AGENT', `ACP_UNKNOWN_AGENT: Unknown ACP agent alias "${alias}" (set it under acp.agents in the user config)`);
}
/**
 * Under disableExternalLLM (OMC_SECURITY=strict, the security config, or the project file of `cwd`), every alias but claude is an
 * external provider. `cwd` is the directory the agent runs in (`--cwd`), so its project file counts.
 */
export function externalAliasBlocked(alias, cwd = process.cwd()) {
    return alias !== 'claude' && isExternalLLMDisabled(cwd);
}
export function assertAgentAllowed(alias, cwd = process.cwd()) {
    if (externalAliasBlocked(alias, cwd)) {
        throw new AcpError('ACP_EXTERNAL_LLM_DISABLED', `External LLM provider "${alias}" is blocked by security policy (disableExternalLLM). Only "claude" is allowed in the current security configuration.`);
    }
}
