/**
 * Directory README Injector Storage
 *
 * Persistent storage for tracking which directory READMEs have been injected per session.
 *
 * Ported from oh-my-opencode's directory-readme-injector hook.
 */

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { getReadmeInjectorStoragePath } from './constants.js';
import type { InjectedPathsData } from './types.js';

/**
 * Get storage file path for a store key: the session id, or the session and subagent id (see injectedRulesStoreKey).
 */
function getStoragePath(sessionID: string): string {
  return join(getReadmeInjectorStoragePath(), `${sessionID}.json`);
}

/**
 * Load set of injected directory paths for a session.
 */
export function loadInjectedPaths(sessionID: string): Set<string> {
  const filePath = getStoragePath(sessionID);
  if (!existsSync(filePath)) return new Set();

  try {
    const content = readFileSync(filePath, 'utf-8');
    const data: InjectedPathsData = JSON.parse(content);
    return new Set(data.injectedPaths);
  } catch {
    return new Set();
  }
}

/**
 * Save set of injected directory paths for a session.
 */
export function saveInjectedPaths(sessionID: string, paths: Set<string>): void {
  const storagePath = getReadmeInjectorStoragePath();
  if (!existsSync(storagePath)) {
    mkdirSync(storagePath, { recursive: true });
  }

  const data: InjectedPathsData = {
    sessionID,
    injectedPaths: Array.from(paths),
    updatedAt: Date.now(),
  };

  writeFileSync(getStoragePath(sessionID), JSON.stringify(data, null, 2));
}

/**
 * Clear injected paths for a session and for each of its subagents. A subagent record is stored as `<session>.<agent>.json`.
 */
export function clearInjectedPaths(sessionID: string): void {
  const storagePath = getReadmeInjectorStoragePath();
  if (!existsSync(storagePath)) return;

  const subagentPrefix = `${sessionID}.`;
  for (const name of readdirSync(storagePath)) {
    if (name === `${sessionID}.json` || (name.startsWith(subagentPrefix) && name.endsWith('.json'))) {
      unlinkSync(join(storagePath, name));
    }
  }
}
