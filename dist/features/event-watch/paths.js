import { getGlobalOmcStatePath } from '../../utils/paths.js';
export function eventWatchStateDir() {
    return getGlobalOmcStatePath('event-watch');
}
/** The running daemon's record: its pid and start time. */
export function eventWatchDaemonFile() {
    return getGlobalOmcStatePath('event-watch', 'daemon.json');
}
/** Last seen HEAD and branch of each watched git repository. */
export function gitStateFile() {
    return getGlobalOmcStatePath('event-watch', 'git.json');
}
/** The state of each websocket subscription of the running daemon: written by the subscriptions, read by `status`. */
export function subscriptionStateFile() {
    return getGlobalOmcStatePath('event-watch', 'subscriptions.json');
}
