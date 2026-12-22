/* global process */
/**
 * Global OMC state root for hook scripts (ESM).
 *
 * Mirrors getGlobalOmcStateRoot() in src/utils/paths.ts; the parity test in
 * src/__tests__/hooks/global-state-root.test.ts keeps the two in step.
 * Precedence: OMC_HOME (its state subdirectory), then the XDG state root on
 * Linux/Unix, then the legacy ~/.omc/state.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

function userHomeDir() {
  if (process.platform === 'win32') {
    return process.env.USERPROFILE || process.env.HOME || homedir();
  }
  return process.env.HOME || homedir();
}

function stateDir() {
  if (process.platform === 'win32') {
    return process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
  }
  return process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
}

export function getGlobalOmcStateRoot() {
  const explicitRoot = process.env.OMC_HOME?.trim();
  if (explicitRoot) {
    return join(explicitRoot, 'state');
  }
  if (process.platform !== 'win32' && process.platform !== 'darwin') {
    return join(stateDir(), 'omc');
  }
  return join(userHomeDir(), '.omc', 'state');
}

export function getGlobalOmcStatePath(...segments) {
  return join(getGlobalOmcStateRoot(), ...segments);
}
