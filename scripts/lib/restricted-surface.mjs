// Narrow tool surface for read-only turns: `omc ask` read-only runs and team workers with a read-only role.
// A read-only turn keeps the provider's own tools and drops what widens it: the MCP servers (Claude gets none; Codex
// gets each server of its Codex home config switched off), Codex web search and Codex native subagents.
// OMC_RESTRICTED_SURFACE=1 turns the surface on, 0 turns it off; unset takes the caller's default (on for omc ask and
// for team workers: the MCP servers carry write tools). Pure argument builders, except that the Codex builder reads the Codex config files.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { scanCodexMcpServers } from './codex-config-names.mjs';

const RESTRICTED_SURFACE_ENV = 'OMC_RESTRICTED_SURFACE';

export const CODEX_FEATURE_ARGS = [
  '-c', 'web_search="disabled"',
  '-c', 'features.multi_agent=false',
  '-c', 'features.multi_agent_v2=false',
];

/** The Claude MCP configuration with no server. `--mcp-config` takes this inline JSON or the path of a file. */
export const CLAUDE_EMPTY_MCP_CONFIG = '{"mcpServers":{}}';

/** `1` turns the surface on and `0` turns it off; unset or any other value takes `defaultOn`. */
export function restrictedSurfaceEnabled(env = process.env, defaultOn = false) {
  const value = env[RESTRICTED_SURFACE_ENV];
  if (value === '1') return true;
  if (value === '0') return false;
  return defaultOn;
}

// An unreadable Codex config fails the run only when the switch is set to 1 explicitly; otherwise it is a skipped note.
function failsOnUnreadable(env) {
  return env[RESTRICTED_SURFACE_ENV] === '1';
}

function codexHomeDir(env) {
  return env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

function serversIn(file, label, strict) {
  let content;
  try {
    content = readFileSync(file, 'utf8');
  } catch (error) {
    // A missing file has no servers. Any other read error is named by its code, never by the path.
    if (error.code === 'ENOENT') return { names: [], skipped: [] };
    if (strict) throw new Error(`${label} unreadable (${error.code ?? 'read error'}): OMC_RESTRICTED_SURFACE=1 needs it readable`);
    return { names: [], skipped: [`${label} unreadable (${error.code ?? 'read error'})`] };
  }
  const scan = scanCodexMcpServers(content);
  return { names: [...scan.names], skipped: scan.skipped.map((note) => `${label}: ${note}`) };
}

/**
 * Names of the Codex MCP servers in the Codex home config, sorted and listed once each, with a note for each server or
 * config that the restriction cannot switch off. The project config (`cwd`/.codex/config.toml) adds no name: Codex may
 * not load it (an untrusted project), and an override for one of its servers would then define a server with no
 * transport. Its servers stay on and are noted.
 */
export function codexMcpServers({ env = process.env, cwd } = {}) {
  const strict = failsOnUnreadable(env);
  const home = serversIn(join(codexHomeDir(env), 'config.toml'), 'codex home config', strict);
  const skipped = [...home.skipped];
  if (cwd !== undefined) {
    const project = serversIn(join(cwd, '.codex', 'config.toml'), 'project codex config', strict);
    skipped.push(...project.skipped);
    for (const name of project.names) {
      if (!home.names.includes(name)) {
        skipped.push(`project codex config: server "${name}" stays on (only the Codex home config is switched off)`);
      }
    }
  }
  return { names: [...home.names].sort(), skipped };
}

/** Codex arguments: one `-c mcp_servers.<name>.enabled=false` per server, then web search and the subagents off. */
export function codexRestrictArgs({ env = process.env, cwd } = {}) {
  const { names, skipped } = codexMcpServers({ env, cwd });
  const serverArgs = names.flatMap((name) => ['-c', `mcp_servers.${name}.enabled=false`]);
  return { args: [...serverArgs, ...CODEX_FEATURE_ARGS], skipped };
}

/**
 * Claude arguments: an MCP configuration with no server. The strict flag keeps the servers of the plugins and the
 * settings out too. `mcpConfig` is the inline JSON or an already quoted file path.
 */
export function claudeRestrictArgs(mcpConfig = CLAUDE_EMPTY_MCP_CONFIG) {
  return ['--strict-mcp-config', '--mcp-config', mcpConfig];
}

/**
 * Arguments that narrow a read-only run of `provider`, with the notes of what the restriction cannot switch off. Empty
 * for a provider without a restricted surface and when the switch is off. `defaultOn` is the caller's default for an
 * unset switch. `mcpConfigFile` replaces the inline Claude configuration, for a shell spawn that would lose its quotes.
 */
export function readOnlyRestriction(provider, { env = process.env, cwd = process.cwd(), defaultOn = false, mcpConfigFile } = {}) {
  if (!restrictedSurfaceEnabled(env, defaultOn)) return { args: [], skipped: [] };
  if (provider === 'codex') return codexRestrictArgs({ env, cwd });
  if (provider === 'claude') return { args: claudeRestrictArgs(mcpConfigFile), skipped: [] };
  return { args: [], skipped: [] };
}
