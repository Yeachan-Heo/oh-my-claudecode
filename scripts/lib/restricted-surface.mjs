// Narrow tool surface for read-only turns: `omc ask` runs in read-only mode and team workers with a read-only role.
// A read-only turn keeps the provider's own tools and drops what widens it: the MCP servers (Claude gets none; Codex
// gets each server of its config switched off), Codex web search and Codex native subagents.
// OMC_RESTRICTED_SURFACE=0 turns the surface off. Pure argument builders, except that the Codex builder reads the
// Codex config files.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { parseCodexMcpServerNames } from './codex-config-names.mjs';

const RESTRICTED_SURFACE_ENV = 'OMC_RESTRICTED_SURFACE';

const CODEX_FEATURE_ARGS = [
  '-c', 'web_search="disabled"',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
];

const CLAUDE_MCP_ARGS = ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];

export function restrictedSurfaceEnabled(env = process.env) {
  return env[RESTRICTED_SURFACE_ENV] !== '0';
}

export function codexHomeDir(env = process.env) {
  return env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

function codexServerNamesIn(file) {
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch (error) {
    // A missing file has no servers; any other read error must fail the caller, not drop a server silently.
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return [...parseCodexMcpServerNames(content)];
}

/** Names of the Codex MCP servers in the Codex home and in the project, sorted and listed once each. */
export function codexMcpServerNames({ codexHome = codexHomeDir(), cwd } = {}) {
  const files = [join(codexHome, 'config.toml')];
  if (cwd !== undefined) files.push(join(cwd, '.codex', 'config.toml'));
  return [...new Set(files.flatMap(codexServerNamesIn))].sort();
}

/** Codex arguments: one `-c mcp_servers.<name>.enabled=false` per server, then web search and the subagents off. */
export function codexRestrictArgs({ codexHome = codexHomeDir(), cwd } = {}) {
  const serverArgs = codexMcpServerNames({ codexHome, cwd }).flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]);
  return [...serverArgs, ...CODEX_FEATURE_ARGS];
}

/** Claude arguments: no MCP server at all, the strict flag keeps the servers of the plugins and settings out too. */
export function claudeRestrictArgs() {
  return [...CLAUDE_MCP_ARGS];
}

/**
 * Arguments that narrow a read-only run of `provider`. Empty for a provider without a restricted surface and when
 * the switch is off.
 */
export function readOnlyRestrictArgs(provider, { env = process.env, cwd = process.cwd() } = {}) {
  if (!restrictedSurfaceEnabled(env)) return [];
  if (provider === 'codex') return codexRestrictArgs({ codexHome: codexHomeDir(env), cwd });
  if (provider === 'claude') return claudeRestrictArgs();
  return [];
}
