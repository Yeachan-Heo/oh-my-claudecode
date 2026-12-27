import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getOmcRoot, resolveSessionStateAnchor } from '../lib/worktree-paths.js';
import type { WorkerProfile } from './allocation-policy.js';
import { readTrackRecord, type TrackRecord } from './track-record.js';

/**
 * Routing inputs read from disk when a team starts. Loaded only when the leader has OMC_TEAM_TRACK_RECORD=1;
 * `undefined` means the switch is off and routing uses the built-in rules alone. Outcome writes do not read
 * this switch: the team config stores the decision (`track_record_enabled`), since worker processes never get it.
 */
export interface TeamRoutingState {
  /** Profiles keyed by worker role or agent type. */
  profiles: Record<string, WorkerProfile>;
  trackRecord: TrackRecord;
}

export function isTeamRoutingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_TEAM_TRACK_RECORD === '1';
}

export function teamProfilesPath(cwd: string): string {
  return join(getOmcRoot(resolveSessionStateAnchor(cwd)), 'team', 'profiles.json');
}

export async function loadTeamRoutingState(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<TeamRoutingState | undefined> {
  if (!isTeamRoutingEnabled(env)) return undefined;
  return { profiles: await readTeamProfiles(cwd), trackRecord: await readTrackRecord(cwd) };
}

/** Profile for a worker: the role's entry wins over the agent type's entry. */
export function workerProfile(
  routing: TeamRoutingState | undefined,
  role: string,
  agentType: string,
): WorkerProfile | undefined {
  return routing?.profiles[role] ?? routing?.profiles[agentType];
}

async function readTeamProfiles(cwd: string): Promise<Record<string, WorkerProfile>> {
  const path = teamProfilesPath(cwd);
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`team_profiles_invalid:${path}:not_json (fix or remove the file)`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`team_profiles_invalid:${path}`);
  }
  const profiles: Record<string, WorkerProfile> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error(`team_profiles_invalid:${path}:${key}`);
    }
    const entry = value as Record<string, unknown>;
    profiles[key] = {
      handles: stringList(entry.handles),
      does_not_handle: stringList(entry.does_not_handle),
      example_tasks: stringList(entry.example_tasks),
      anti_examples: stringList(entry.anti_examples),
    };
  }
  return profiles;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}
