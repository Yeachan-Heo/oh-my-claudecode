/**
 * Agent CLI version check. Off unless OMC_AGENT_CLI_UPDATE_CHECK=1: then nothing is queried or written.
 *
 * A team start records the agents it used. A detached child reads the installed and latest version of each agent used in
 * the last 30 days: at most once a day, and at once for an agent the last check did not cover. The HUD shows the agents
 * that are behind; the team start does not show them.
 */

import { spawn, type SpawnOptions } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probeTeamCli, type CliProbeResult } from '../../team/cli-detection.js';
import { isBuiltinAgentType, type BuiltinAgentType } from '../../team/providers.js';
import { childEnv } from '../../utils/windows-search.js';
import { defaultReleaseDeps, isReleaseSourceAgent, latestRelease, type ReleaseDeps } from './releases.js';
import { readAgentCliUpdateState, updateAgentCliUpdateState, type AgentCliUpdateState, type AgentCliVersions } from './state.js';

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

/** The agents to check: built-in agents with a release source that a team used in the last 30 days. */
function checkTargets(state: AgentCliUpdateState, now: number): BuiltinAgentType[] {
  return Object.entries(state.used)
    .filter(([agent, at]) => isBuiltinAgentType(agent) && isReleaseSourceAgent(agent) && now - Date.parse(at) < USED_WINDOW_MS)
    .map(([agent]) => agent as BuiltinAgentType);
}

// A release candidate keeps its suffix (0.180.0-alpha.1). cursor adds a build hash after its date (2026.12.29-c9d2c23) that
// the registry does not list, so only the date is kept for cursor.
function installedVersion(agent: BuiltinAgentType, result: CliProbeResult): string | undefined {
  const version = /\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?/.exec(result.version ?? '')?.[0];
  if (version === undefined) return undefined;
  return agent === 'cursor' ? version.replace(/-.*$/, '') : version;
}

/**
 * Checks the agents used in the last 30 days, and stores their versions. An agent that is not installed, or that is no
 * longer used, loses its entry. A source that cannot be read keeps the previous entry.
 */
export async function runAgentCliCheck(options: AgentCliCheckOptions = {}): Promise<void> {
  const { env = process.env, now = Date.now(), probe = probeTeamCli, release = defaultReleaseDeps } = options;
  if (!agentCliUpdateCheckEnabled(env)) return;
  const targets = checkTargets(readAgentCliUpdateState(), now);
  // Null means not installed: the entry is removed. A missing key means the probe or the source failed: the entry stays.
  const results: Record<string, AgentCliVersions | null> = {};
  for (const agent of targets) {
    const probed = probe(agent);
    if (!probed.found) {
      results[agent] = null;
      continue;
    }
    const installed = installedVersion(agent, probed);
    if (installed === undefined) continue;
    let latest: string | undefined;
    try {
      // latestRelease picks the opencode package by the core version, so a prerelease of 2.0.0 gets the 2.x package.
      latest = await latestRelease(agent, installed.replace(/-.*$/, ''), release);
    } catch {
      continue;
    }
    if (latest !== undefined) results[agent] = { installed, latest };
  }
  updateAgentCliUpdateState((current) => {
    const agents: Record<string, AgentCliVersions> = {};
    for (const agent of targets) {
      const versions = agent in results ? results[agent] : current.agents[agent];
      if (versions) agents[agent] = versions;
    }
    return { ...current, agents };
  });
}

/**
 * The built check module. The bundle sits in bridge/ and the build in dist/features/agent-cli-updates/, both under the
 * package root, so the search goes up from this file until the built module is found. Undefined when there is none.
 */
function builtCheckPath(): string | undefined {
  const built = join('dist', 'features', 'agent-cli-updates', 'check.js');
  for (let dir = dirname(fileURLToPath(import.meta.url)); ; dir = dirname(dir)) {
    const candidate = join(dir, built);
    if (existsSync(candidate)) return candidate;
    if (dirname(dir) === dir) return undefined;
  }
}

function childSource(check: string): string {
  return `import(${JSON.stringify(pathToFileURL(check).href)}).then((m) => m.runAgentCliCheck()).catch(() => {});`;
}

/**
 * Starts the check in a detached child when a used agent has a release source and either the last check is at least a day
 * old, or such an agent was not among the agents of the last check. The start is recorded before the child runs, and a
 * failed source does not make the agent due again the same day. With no target, the entries of earlier checks are dropped.
 * Returns true when a child was started. `checkPath` overrides the built check module.
 */
export function scheduleAgentCliCheck(options: { env?: NodeJS.ProcessEnv; now?: number; spawnFn?: AgentCliSpawn; checkPath?: string } = {}): boolean {
  const { env = process.env, now = Date.now(), spawnFn = spawn, checkPath } = options;
  if (!agentCliUpdateCheckEnabled(env) || env.OMC_HOOK_BACKGROUND_CHILD === '1') return false;
  const state = readAgentCliUpdateState();
  const targets = checkTargets(state, now);
  if (targets.length === 0) {
    if (Object.keys(state.agents).length > 0) updateAgentCliUpdateState((current) => ({ ...current, agents: {} }));
    return false;
  }
  const lastCheck = state.checkedAt ?? 0;
  const dailyDue = state.checkedAt === undefined || now - lastCheck >= DAY_MS;
  const newAgent = targets.some((agent) => !state.checkedAgents.includes(agent));
  if (!dailyDue && !newAgent) return false;
  const check = checkPath ?? builtCheckPath();
  if (check === undefined) return false;
  updateAgentCliUpdateState((current) => ({ ...current, checkedAt: now, checkedAgents: targets }));
  try {
    const child = spawnFn(process.execPath, ['--input-type=module', '-e', childSource(check)], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: childEnv({ ...env, OMC_HOOK_BACKGROUND_CHILD: '1' }),
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // A start that fails at once restores the previous check time, so the next session start tries again.
    updateAgentCliUpdateState((current) => ({ ...current, checkedAt: state.checkedAt, checkedAgents: state.checkedAgents }));
    return false;
  }
  return true;
}
