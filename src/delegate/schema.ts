/**
 * `.omc/delegate.jsonc`: the typed face of scripts/lib/delegate-config.mjs, which holds the parser that the hook guard
 * shares with the command line.
 */

import {
  DELEGATE_CONFIG_RELATIVE_PATH,
  findDelegateConfigPath,
  parseDelegateConfig,
  readDelegateConfig,
  type DelegateConfigRead,
  type DelegateFileConfig,
} from '../../scripts/lib/delegate-config.mjs';

export { DELEGATE_CONFIG_RELATIVE_PATH, findDelegateConfigPath, parseDelegateConfig };
export type DelegateConfig = DelegateFileConfig;
export type DelegateLevel = DelegateFileConfig['level'];

/** Reads and validates the delegate file under `cwd`. A missing file is `exists: false`, never an error. */
export function loadDelegateConfig(cwd: string): DelegateConfigRead {
  return readDelegateConfig(cwd);
}
