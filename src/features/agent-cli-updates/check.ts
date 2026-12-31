/**
 * Agent CLI version check. Off unless OMC_AGENT_CLI_UPDATE_CHECK=1: then nothing is queried or written.
 *
 * A team start records the agents it used. A detached child, at most once a day, reads the installed and latest version of
 * each agent used in the last 30 days, and the HUD and the team check show the agents that are behind.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probeTeamCli, type CliProbeResult } from '../../team/cli-detection.js';
import { isBuiltinAgentType, type BuiltinAgentType } from '../../team/providers.js';
import { childEnv } from '../../utils/windows-search.js';
import { compareVersions } from '../../utils/semver-compare.js';
import { defaultReleaseDeps, isReleaseSourceAgent, latestRelease, type ReleaseDeps } from './releases.js';
import { readAgentCliUpdateState, updateAgentCliUpdateState, type AgentCliUpdateState } from './state.js';

export const AGENT_CLI_UPDATE_CHECK_ENV = 'OMC_AGENT_CLI_UPDATE_CHECK';

const DAY_MS = 24 * 60 * 60 * 1000;
const USED_WINDOW_MS = 30 * DAY_MS;

export interface AgentCliCheckOptions {
  env?: NodeJS.ProcessEnv;
  now?: number;
  probe?: (agent: BuiltinAgentType) => CliProbeResult;
  release?: ReleaseDeps;
}

export interface AgentCliSpawnChild {
  on(event: 'error', listener: () => void): unknown;
  unref(): unknown;
}

export type AgentCliSpawn = (command: string, args: string[], options: SpawnOptions) => AgentCliSpawnChild;

export function agentCliUpdateCheckEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[AGENT_CLI_UPDATE_CHECK_ENV] === '1';
}

/** Records that a team start used these agents. Built-in names only; custom providers have no source. */
export function markAgentsUsed(agentTypes: readonly string[], options: { env?: NodeJS.ProcessEnv; now?: number } = {}): void {
  const { env = process.env, now = Date.now() } = options;
  if (!agentCliUpdateCheckEnabled(env)) return;
  const agents = [...new Set(agentTypes.filter(isBuiltinAgentType))];
  if (agents.length === 0) return;
  const iso = new Date(now).toISOString();
  try {
    updateAgentCliUpdateState((state) => ({ ...state, used: { ...state.used, ...Object.fromEntries(agents.map((agent) => [agent, iso])) } }));
  } catch {
    // Best effort: a failed write of this record must not fail the team start.
  }
}

function installedVersion(result: CliProbeResult): string | undefined {
  if (!result.found) return undefined;
  return /\d+\.\d+\.\d+/.exec(result.version ?? '')?.[0];
}

/**
 * Checks the agents used in the last 30 days that are installed, and stores their versions. An agent that is not installed
 * loses its entry. A source that cannot be read keeps the previous entry.
 */
export async function runAgentCliCheck(options: AgentCliCheckOptions = {}): Promise<void> {
  const { env = process.env, now = Date.now(), probe = probeTeamCli, release = defaultReleaseDeps } = options;
  if (!agentCliUpdateCheckEnabled(env)) return;
  const state = readAgentCliUpdateState();
  const targets = Object.entries(state.used)
    .filter(([agent, at]) => isBuiltinAgentType(agent) && isReleaseSourceAgent(agent) && now - Date.parse(at) < USED_WINDOW_MS)
    .map(([agent]) => agent as BuiltinAgentType);
  // Null means not installed: the entry is removed.
  const results: Record<string, { installed: string; latest: string } | null> = {};
  for (const agent of targets) {
    const installed = installedVersion(probe(agent));
    if (installed === undefined) {
      results[agent] = null;
      continue;
    }
    let latest: string | undefined;
    try {
      latest = await latestRelease(agent, installed, release);
    } catch {
      continue;
    }
    if (latest !== undefined) results[agent] = { installed, latest };
  }
  if (Object.keys(results).length === 0) return;
  updateAgentCliUpdateState((current) => {
    const agents = { ...current.agents };
    for (const [agent, versions] of Object.entries(results)) {
      if (versions === null) delete agents[agent];
      else agents[agent] = versions;
    }
    return { ...current, agents };
  });
}

function childSource(): string {
  const check = pathToFileURL(fileURLToPath(new URL('./check.js', import.meta.url))).href;
  return `import(${JSON.stringify(check)}).then((m) => m.runAgentCliCheck()).catch(() => {});`;
}

/**
 * Starts the check in a detached child when agents are recorded and the last check is at least a day old. The start is
 * recorded before the child runs. Returns true when a child was started.
 */
export function scheduleAgentCliCheck(options: { env?: NodeJS.ProcessEnv; now?: number; spawnFn?: AgentCliSpawn } = {}): boolean {
  const { env = process.env, now = Date.now(), spawnFn = spawn } = options;
  if (!agentCliUpdateCheckEnabled(env) || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  const state = readAgentCliUpdateState();
  if (Object.keys(state.used).length === 0) return false;
  if (state.checkedAt !== undefined && now - state.checkedAt < DAY_MS) return false;
  updateAgentCliUpdateState((current) => ({ ...current, checkedAt: now }));
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', childSource()], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv({ ...env, OMC_HOOK_BACKGROUND_CHILD: '1' }),
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // A start that fails at once restores the previous check time, so the next session start tries again.
    updateAgentCliUpdateState((current) => ({ ...current, checkedAt: state.checkedAt }));
    return false;
  }
  return true;
}

/**
 * The agents that are behind, as `codex 0.180.0 (installed 0.177.0)`, or null when none is. A version already in `tried` is
 * left out.
 */
export function updatesLine(state: AgentCliUpdateState): string | null {
  const parts = Object.keys(state.agents).sort().flatMap((agent) => {
    const { installed, latest } = state.agents[agent];
    if (state.tried[agent] === latest || compareVersions(latest, installed) <= 0) return [];
    return [`${agent} ${latest} (installed ${installed})`];
  });
  return parts.length > 0 ? parts.join(', ') : null;
}
