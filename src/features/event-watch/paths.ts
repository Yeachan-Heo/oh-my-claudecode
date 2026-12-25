import { getGlobalOmcStatePath } from '../../utils/paths.js';

export function eventWatchStateDir(): string {
  return getGlobalOmcStatePath('event-watch');
}

/** The running daemon's record: its pid and start time. */
export function eventWatchDaemonFile(): string {
  return getGlobalOmcStatePath('event-watch', 'daemon.json');
}

/** Last seen HEAD and branch of each watched git repository. */
export function gitStateFile(): string {
  return getGlobalOmcStatePath('event-watch', 'git.json');
}
