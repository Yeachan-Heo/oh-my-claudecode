/**
 * Rules Storage
 *
 * Persistent storage for tracking injected rules per session.
 *
 * Ported from oh-my-opencode's rules-injector hook.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
} from 'fs';
import { join } from 'path';
import { createHash } from 'crypto';
import { getRulesInjectorStoragePath } from './constants.js';
import type { InjectedRulesData } from './types.js';

/**
 * Get storage path for a session.
 */
function getStoragePath(sessionId: string): string {
  return join(getRulesInjectorStoragePath(), `${sessionId}.json`);
}

const SAFE_AGENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,100}$/;

/**
 * The store key of a session and one of its subagents: `<session>.<agent>`, which becomes the file name `<key>.json`.
 * The agent id comes from the hook input, so an id outside the safe pattern keeps its own key instead of its raw text:
 * unsafe characters become "_" and a short sha256 of the original id is added. "../x" and "a:b" then stay inside the
 * store directory and do not collide with each other or with a plain id.
 */
export function injectedRulesStoreKey(sessionId: string, agentId: string): string {
  if (!agentId) return sessionId;
  if (SAFE_AGENT_ID_PATTERN.test(agentId)) return `${sessionId}.${agentId}`;
  const safe = agentId.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80);
  return `${sessionId}.${safe}-${createHash('sha256').update(agentId).digest('hex').slice(0, 10)}`;
}

/**
 * Load injected rules for a session.
 */
export function loadInjectedRules(sessionId: string): {
  contentHashes: Set<string>;
  realPaths: Set<string>;
} {
  const filePath = getStoragePath(sessionId);
  if (!existsSync(filePath)) {
    return { contentHashes: new Set(), realPaths: new Set() };
  }

  try {
    const content = readFileSync(filePath, 'utf-8');
    const data: InjectedRulesData = JSON.parse(content);
    return {
      contentHashes: new Set(data.injectedHashes),
      realPaths: new Set(data.injectedRealPaths ?? []),
    };
  } catch {
    return { contentHashes: new Set(), realPaths: new Set() };
  }
}

/**
 * Save injected rules for a session.
 */
export function saveInjectedRules(
  sessionId: string,
  data: { contentHashes: Set<string>; realPaths: Set<string> }
): void {
  const storagePath = getRulesInjectorStoragePath();
  if (!existsSync(storagePath)) {
    mkdirSync(storagePath, { recursive: true });
  }

  const storageData: InjectedRulesData = {
    sessionId,
    injectedHashes: [...data.contentHashes],
    injectedRealPaths: [...data.realPaths],
    updatedAt: Date.now(),
  };

  writeFileSync(getStoragePath(sessionId), JSON.stringify(storageData, null, 2));
}

/**
 * Clear injected rules for a session.
 */
export function clearInjectedRules(sessionId: string): void {
  const filePath = getStoragePath(sessionId);
  if (existsSync(filePath)) {
    unlinkSync(filePath);
  }
}
