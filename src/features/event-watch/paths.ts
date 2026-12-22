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

/** The state of each websocket subscription of the running daemon: written by the subscriptions, read by `status`. */
export function subscriptionStateFile(): string {
  return getGlobalOmcStatePath('event-watch', 'subscriptions.json');
}
