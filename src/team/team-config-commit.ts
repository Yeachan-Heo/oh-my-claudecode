import { migrateTeamConfigRevision, readRevisionedTeamConfig, saveTeamConfigAtRevision, type SaveTeamConfigAtRevisionOptions } from './monitor.js';
import { currentProcessStartIdentity } from './team-owner-epoch.js';
import type { TeamConfig, TeamSleepState } from './types.js';

/** Retries of a write after a lost revision race, on top of the first attempt. */
const SAVE_RETRIES = 5;

export interface Refusal {
  reason: string;
  message: string;
}

/** A plan of one config write: a refusal, a write with what the caller needs back, or no write. */
export type Planned<T> = { refused: Refusal } | { config: TeamConfig; info: T } | { unchanged: T };

export async function loadConfig(teamName: string, cwd: string): Promise<{ config: TeamConfig; stateRevision: number } | null> {
  return (await readRevisionedTeamConfig(teamName, cwd)) ?? (await migrateTeamConfigRevision(teamName, cwd));
}

/**
 * Writes the config at the revision it was read at. A lost revision race plans again on the fresh copy, so a change another
 * writer made is kept. A plan may refuse or leave the config unchanged. `hostRebind` is passed to the write as the caller's
 * authorization of a tmux server change.
 */
export async function commitRevisioned<T>(
  teamName: string,
  cwd: string,
  plan: (config: TeamConfig) => Planned<T>,
  options: Pick<SaveTeamConfigAtRevisionOptions, 'hostRebind'> = {},
): Promise<Planned<T>> {
  for (let attempt = 0; attempt <= SAVE_RETRIES; attempt++) {
    const current = await loadConfig(teamName, cwd);
    if (!current) return { refused: { reason: 'team_not_active', message: `Team "${teamName}" is not active.` } };
    const planned = plan(current.config);
    if (!('config' in planned)) return planned;
    const next: TeamConfig = { ...planned.config, state_revision: current.stateRevision + 1 };
    if (await saveTeamConfigAtRevision(next, current.stateRevision, cwd, undefined, options)) return { config: next, info: planned.info };
  }
  throw new Error('stale_state_revision');
}

/** The sleep owner of this process; `identityError` is thrown when the process start cannot be read. */
export function currentOwner(identityError: string): TeamSleepState['owner'] {
  const processStartedAt = currentProcessStartIdentity();
  if (!processStartedAt) throw new Error(identityError);
  return { pid: process.pid, process_started_at: processStartedAt };
}

export function sameOwner(a: TeamSleepState['owner'], b: TeamSleepState['owner']): boolean {
  return a.pid === b.pid && a.process_started_at === b.process_started_at;
}

export function withSleep(config: TeamConfig, sleep: TeamSleepState | undefined): TeamConfig {
  const next: TeamConfig = { ...config };
  if (sleep) next.sleep = sleep;
  else delete next.sleep;
  return next;
}
