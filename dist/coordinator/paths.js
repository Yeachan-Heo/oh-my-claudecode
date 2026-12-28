import { join } from 'node:path';
import { getGlobalOmcStatePath } from '../utils/paths.js';
/**
 * Locations of the coordinator state under the global OMC state root (the same root the hook scripts use,
 * scripts/lib/global-state-root.mjs). The event, answer and permission files are named by scripts/lib/coordinator-events.mjs,
 * the one place that knows their layout.
 */
export function coordinatorStateDir() {
    return getGlobalOmcStatePath('coordinator');
}
export function registryPath() {
    return join(coordinatorStateDir(), 'sessions.json');
}
export function registryLockPath() {
    return join(coordinatorStateDir(), 'sessions.json.lock');
}
export function settingsDir() {
    return join(coordinatorStateDir(), 'settings');
}
export function backupsDir() {
    return join(coordinatorStateDir(), 'backups');
}
