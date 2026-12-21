/**
 * `omc delegate init`: writes `.omc/delegate.jsonc` and returns the permission rules to paste into the settings. The file is
 * created exclusively, so an existing delegate file is never overwritten. OMC does not edit the user's settings.
 */

import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { compile, type PermissionRules } from './compile.js';
import { DELEGATE_CONFIG_RELATIVE_PATH, parseDelegateConfig } from './schema.js';

export interface DelegateInitOptions {
  cwd: string;
  level: number;
  read?: string[];
  draft?: string[];
  send?: string[];
  admin?: string[];
  hardBlock?: string[];
}

export interface DelegateInitResult {
  path: string;
  permissions: PermissionRules;
}

export function initDelegateFile(options: DelegateInitOptions): DelegateInitResult {
  const document = {
    level: options.level,
    tools: {
      read: options.read ?? [],
      draft: options.draft ?? [],
      send: options.send ?? [],
      admin: options.admin ?? [],
    },
    hardBlocks: options.hardBlock ?? [],
    audit: true,
  };
  const parsed = parseDelegateConfig(JSON.stringify(document));
  if (parsed.config === null) throw new Error(parsed.findings.join('; '));

  const path = join(options.cwd, DELEGATE_CONFIG_RELATIVE_PATH);
  mkdirSync(dirname(path), { recursive: true });
  // The flag `wx` fails with EEXIST when the file is there: an existing delegate file is never replaced.
  writeFileSync(path, `${JSON.stringify(document, null, 2)}\n`, { flag: 'wx' });
  return { path, permissions: compile(parsed.config) };
}
