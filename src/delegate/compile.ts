/**
 * The permission rules of a delegate file, as Claude Code settings rules (`permissions.allow`, `ask`, `deny`).
 *
 * Level 1 denies send. Level 2 asks on send: an explicit ask rule asks in every permission mode, bypassPermissions included.
 * Level 3 sends without a question. Admin and hard blocks are denied at every level. Read and draft tools are allowed; level 3 also allows send.
 */

import type { DelegateConfig } from './schema.js';

export interface PermissionRules {
  allow: string[];
  ask: string[];
  deny: string[];
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

export function compile(config: DelegateConfig): PermissionRules {
  const { level, tools, hardBlocks } = config;
  const deny = level === 1 ? [...tools.send, ...tools.admin, ...hardBlocks] : [...tools.admin, ...hardBlocks];
  const ask = level === 2 ? [...tools.send] : [];
  const allow = level === 3 ? [...tools.read, ...tools.draft, ...tools.send] : [...tools.read, ...tools.draft];
  return {
    allow: unique(allow),
    ask: unique(ask),
    deny: unique(deny),
  };
}
